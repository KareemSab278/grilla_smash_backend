/*
    ORDER ROUTES

    POST  /orders                     create an order
    GET   /orders/:branchId           ACTIVE orders (PENDING / ACCEPTED / PREPARING / READY), newest first
    GET   /orders/history/:branchId   every order from the last 30 days, any status, newest first
    PATCH /orders/status              { id, status }

    Main products and modifiers are priced by the server. Meal upgrades are submitted as frontend snapshots.

    Unit price = branch override or product price + selected modifiers + meal upgrade and surcharges.

    Product / modifier names and prices are copied onto the order (snapshots)
        so later menu edits never change old orders.

    Modifiers are checked against the groups attached to the product
        (membership, required, min / max).

    order_number is a per-branch counter, allocated under an advisory lock
        so simultaneous orders can never get the same number.

    BUY_X_GET_Y offers are applied automatically to normal items: the free units are added as items priced 0
        (see offerPricing.ts freeItems).

    Offers (bundles) are sent as { offer_id, quantity, rules: [{ offer_rule_id, items: [{ product_id, modifier_ids }] }] }.
        offerPricing.ts validates the picks against the offer and works out the discount.
        Bundle products are saved as order items tagged with offer_id / offer_rule_id (unit_price is the list price),
        the discount goes on orders.discount + one order_offers row per bundle,
        and total = subtotal - discount + delivery fee.

    The whole create runs in one transaction.
*/

import express from "express";
import type { Request, Response } from "express";
import { CONFIG } from "../config";
import { QUERIES } from "../queries/queries";
import sql, { dbAll, dbGet, dbRun, transaction } from "../database/db";
import type { Db } from "../database/db";
import { badRequest, notFound } from "../helpers/errors";
import { getRequiredRow, groupBy, newId, orNull, requireRow, unique } from "../helpers/helpers";
import { notifyOrderStatus } from "../notifications/orderEmails";
import { notifyKdsOfNewOrder } from "../notifications/kdsNotification";
import { calculateDeliveryPricing } from "../payment/deliveryPricing";
import { resolveRemovedIngredients } from "../payment/ingredientRemoval";
import { parseInput } from "../middleware/validate";
import { loadAutomaticOffers, loadOffer } from "./offers";
import { freeItems, priceBundle } from "../payment/offerPricing";
import type { PricedBundle } from "../payment/offerPricing";
import type { MealUpgradeSnapshot } from "../payment/mealUpgradePricing";
import { deliveryQuoteSchema, orderCreateSchema, orderStatusUpdateSchema } from "../database/schemas";
import type { OrderCreate } from "../database/schemas";
import type {
    BranchRow,
    OrderItemModifierRow,
    OrderItemResponse,
    OrderItemRow,
    OrderPricingGroupRow,
    OrderPricingModifierRow,
    OrderPricingProductRow,
    OrderResponse,
    OrderRow,
    OrderStatus,
    OrderStatusResponse,
} from "../types";

const router = express.Router();

router.get("/orders/history/:branchId", async (req, res) => await getOrderHistory(req, res));
router.get("/orders/:branchId", async (req, res) => await getActiveOrders(req, res));
router.post("/orders", async (req, res) => await createOrder(req, res));
router.patch("/orders/status", async (req, res) => await updateOrderStatus(req, res));

// ========================================

type BranchParams = { branchId: string };

type OrdersResponse = { orders: OrderResponse[] };

type CreateOrderResponse = {
    order_id: string;
    order_number: number;
    subtotal: number;
    discount: number;
    total: number;
    message: string;
};

// what the kitchen / KDS still has to deal with
const ACTIVE_STATUSES: readonly OrderStatus[] = ["PENDING", "ACCEPTED", "PREPARING", "READY"];

const orderLog = (event: string, details: Record<string, unknown>): void => {
    if (!CONFIG.isDevelopment) return;
    console.info(`[orders] ${event}`, details);
};

const databaseErrorDetails = (err: unknown): Record<string, unknown> => {
    const details: Record<string, unknown> = {
        errorType: err instanceof Error ? err.name : "UnknownError",
    };

    if (err !== null && typeof err === "object") {
        const metadata = err as Record<string, unknown>;
        for (const key of ["code", "table_name", "column_name", "constraint_name"] as const) {
            const value = metadata[key];
            if (typeof value === "string") details[key] = value;
        }
    }

    return details;
};

// ========================================
// READ
// ========================================

// two queries for all items and all modifiers of the given orders, stitched together in memory
const attachItems = async (db: Db, orders: readonly OrderRow[]): Promise<OrderResponse[]> => {
    if (orders.length === 0) return [];

    const items = await dbAll<OrderItemRow>(db, QUERIES.GET.ORDER_ITEMS, [orders.map(order => order.id)]);
    const modifiers =
        items.length > 0
            ? await dbAll<OrderItemModifierRow>(db, QUERIES.GET.ORDER_ITEM_MODIFIERS, [items.map(item => item.id)])
            : [];

    const itemsByOrder = groupBy(items, item => item.order_id);
    const modifiersByItem = groupBy(modifiers, modifier => modifier.order_item_id);

    return orders.map(order => ({
        ...order,
        items: (itemsByOrder.get(order.id) ?? []).map(
            (item): OrderItemResponse => ({ ...item, modifiers: modifiersByItem.get(item.id) ?? [] })
        ),
    }));
};

const assertBranchExists = async (db: Db, branchId: string): Promise<void> => {
    await getRequiredRow<BranchRow>(db, QUERIES.GET.BRANCH_BY_ID, branchId, "branch");
};

// ========================================

const getActiveOrders = async (req: Request<BranchParams>, res: Response<OrdersResponse>): Promise<void> => {
    const { branchId } = req.params;

    await assertBranchExists(sql, branchId);

    const orders = await dbAll<OrderRow>(sql, QUERIES.GET.ACTIVE_ORDERS, [branchId, ACTIVE_STATUSES]);

    res.json({ orders: await attachItems(sql, orders) });
};

// ========================================

// every order (any status) from the last 30 days, newest first
const getOrderHistory = async (req: Request<BranchParams>, res: Response<OrdersResponse>): Promise<void> => {
    const { branchId } = req.params;

    await assertBranchExists(sql, branchId);

    const orders = await dbAll<OrderRow>(sql, QUERIES.GET.ORDER_HISTORY, [branchId]);

    res.json({ orders: await attachItems(sql, orders) });
};

// ========================================
// CREATE
// ========================================

type PricedModifier = { id: string; name: string; price: number };

type PricedItem = {
    productId: string;
    offerId: string | null;
    offerRuleId: string | null;
    name: string;
    quantity: number;
    unitPrice: number;
    total: number;
    notes: string | null;
    removedIngredients: string[];
    modifiers: PricedModifier[];
    mealUpgrade?: MealUpgradeSnapshot;
};

// checks a product's selected modifiers against its attached groups (membership + min/max) and returns them
const resolveModifiers = (
    productName: string,
    selectedIds: readonly string[],
    groups: readonly OrderPricingGroupRow[],
    available: readonly OrderPricingModifierRow[]
): PricedModifier[] => {
    const availableById = new Map(available.map(modifier => [modifier.id, modifier]));
    const selected = selectedIds.map(modifierId => {
        const modifier = availableById.get(modifierId);
        if (!modifier) throw badRequest(`Modifier ${modifierId} is not available for '${productName}'`);
        return modifier;
    });

    for (const group of groups) {
        const hasChoices = available.some(modifier => modifier.modifier_group_id === group.id);
        const count = selected.filter(modifier => modifier.modifier_group_id === group.id).length;
        const minimum = hasChoices && group.required ? Math.max(group.min_selections, 1) : group.min_selections;

        if (count < minimum) throw badRequest(`'${productName}' needs at least ${minimum} from '${group.name}'`);
        if (count > group.max_selections) {
            throw badRequest(`'${productName}' allows at most ${group.max_selections} from '${group.name}'`);
        }
    }

    return selected.map(({ id, name, price }) => ({ id, name, price }));
};

// Mains and modifiers use database prices; meal upgrades use the submitted basket snapshot.
export const priceItems = async (db: Db, data: OrderCreate): Promise<PricedItem[]> => {
    const productIds = unique(data.items.map(item => item.product_id));

    const [products, groups, modifiers] = await Promise.all([
        dbAll<OrderPricingProductRow>(db, QUERIES.GET.ORDER_PRICING_PRODUCTS, [data.branch_id, productIds]),
        dbAll<OrderPricingGroupRow>(db, QUERIES.GET.ORDER_PRICING_GROUPS, [productIds]),
        dbAll<OrderPricingModifierRow>(db, QUERIES.GET.ORDER_PRICING_MODIFIERS, [productIds]),
    ]);

    const productsById = new Map(products.map(product => [product.id, product]));
    const groupsByProduct = groupBy(groups, group => group.product_id);
    const modifiersByProduct = groupBy(modifiers, modifier => modifier.product_id);

    return data.items.map(item => {
        const product = productsById.get(item.product_id);
        if (!product) throw notFound(`product ${item.product_id} not found`);

        if (!product.active || product.branch_unavailable || product.hidden) {
            throw badRequest(`'${product.name}' is not available at this branch`);
        }

        if (new Set(item.modifier_ids).size !== item.modifier_ids.length) {
            throw badRequest(`Duplicate modifiers selected for '${product.name}'`);
        }

        const itemModifiers = resolveModifiers(
            product.name,
            item.modifier_ids,
            groupsByProduct.get(item.product_id) ?? [],
            modifiersByProduct.get(item.product_id) ?? []
        );
        const removedIngredients = resolveRemovedIngredients(
            product.name,
            item.removed_ingredients,
            product.ingredients
        );

        const unitPrice =
            (product.price_override ?? product.price) +
            itemModifiers.reduce((sum, modifier) => sum + modifier.price, 0) +
            (item.meal_upgrade
                ? item.meal_upgrade.price + item.meal_upgrade.choices.reduce((sum, choice) => sum + choice.surcharge, 0)
                : 0);

        return {
            productId: product.id,
            offerId: null,
            offerRuleId: null,
            name: product.name,
            quantity: item.quantity,
            unitPrice,
            total: unitPrice * item.quantity,
            notes: item.notes ?? null,
            removedIngredients,
            modifiers: itemModifiers,
            mealUpgrade: item.meal_upgrade,
        };
    });
};

type PricedOrderOffers = { bundles: PricedBundle[]; items: PricedItem[] };

// bundles are validated and priced from the offer stored in the database, the client only sends ids
const priceOffers = async (db: Db, data: OrderCreate): Promise<PricedOrderOffers> => {
    if (data.offers.length === 0) return { bundles: [], items: [] };

    const productIds = unique(data.offers.flatMap(bundle => bundle.rules.flatMap(rule => rule.items.map(item => item.product_id))));
    const [products, loadedOffers] = await Promise.all([
        dbAll<OrderPricingProductRow>(db, QUERIES.GET.ORDER_PRICING_PRODUCTS, [data.branch_id, productIds]),
        Promise.all(unique(data.offers.map(bundle => bundle.offer_id)).map(offerId => loadOffer(db, offerId))),
    ]);

    const productsById = new Map(products.map(product => [product.id, product]));
    const offersById = new Map(loadedOffers.map(offer => [offer.id, offer]));
    const now = new Date();

    const bundles = data.offers.map(bundle => {
        const offer = offersById.get(bundle.offer_id);
        if (!offer) throw notFound(`offer ${bundle.offer_id} not found`);
        return priceBundle(offer, bundle, productsById, now);
    });

    const items = bundles.flatMap(bundle =>
        bundle.items.map(
            (item): PricedItem => ({
                productId: item.productId,
                offerId: bundle.offerId,
                offerRuleId: item.ruleId,
                name: item.name,
                quantity: item.quantity,
                unitPrice: item.unitPrice,
                total: item.total,
                notes: null,
                removedIngredients: item.removedIngredients,
                modifiers: item.modifiers,
            })
        )
    );

    return { bundles, items };
};

// BUY_X_GET_Y: the free units earned by the normal items are added as items priced 0
const priceFreeItems = async (db: Db, items: readonly PricedItem[]): Promise<PricedItem[]> => {
    if (items.length === 0) return [];

    const offers = await loadAutomaticOffers(db);

    return freeItems(offers, items, new Date()).map(
        (free): PricedItem => ({
            productId: free.productId,
            offerId: free.offerId,
            offerRuleId: free.ruleId,
            name: `${free.name} (free)`,
            quantity: free.quantity,
            unitPrice: 0,
            total: 0,
            notes: null,
            removedIngredients: [],
            modifiers: [],
        })
    );
};

export const insertItems = async (db: Db, orderId: string, items: readonly PricedItem[]): Promise<void> => {
    for (const item of items) {
        const itemId = newId();

        await dbRun(db, QUERIES.POST.ORDER_ITEM, [
            itemId,
            orderId,
            item.productId,
            item.offerId,
            item.offerRuleId,
            item.name,
            item.quantity,
            item.unitPrice,
            item.total,
            orNull(item.notes),
            item.removedIngredients,
            item.mealUpgrade ? JSON.stringify(item.mealUpgrade) : null,
        ]);

        for (const modifier of item.modifiers) {
            await dbRun(db, QUERIES.POST.ORDER_ITEM_MODIFIER, [newId(), itemId, modifier.id, modifier.name, modifier.price]);
        }
    }
};

// ========================================

const insertOrder = async (data: OrderCreate): Promise<{ order: OrderRow; inserted: boolean }> => {
    const payRef = data.payment?.payment_reference;

    orderLog("create.received", {
        branchId: data.branch_id,
        orderType: data.order_type,
        hasPayment: Boolean(data.payment),
        hasPaymentReference: Boolean(payRef?.trim()),
        paymentProvider: data.payment?.provider ?? null,
        paymentReference: payRef ?? null,
    });

    if (data.payment && !payRef?.trim()) {
        orderLog("payment_reference.missing", { branchId: data.branch_id });
        throw new Error("Payment reference is required when payment is provided");
    }

    let deliveryFee = 0;
    if (data.order_type === "DELIVERY") {
        const deliveryAddress = parseInput(deliveryQuoteSchema, data);
        const branch = await getRequiredRow<BranchRow>(
            sql,
            QUERIES.GET.BRANCH_BY_ID,
            deliveryAddress.branch_id,
            "branch"
        );
        ({ feePence: deliveryFee } = await calculateDeliveryPricing(branch, deliveryAddress));
    }

    const result = await transaction(async tx => {
        if (payRef) {
            await dbRun(tx, QUERIES.GET.LOCK_ORDER_PAYMENT_REFERENCE, [payRef]);
            const existing = await dbGet<OrderRow>(tx, QUERIES.GET.ORDER_BY_PAYMENT_REFERENCE, [payRef]);
            if (existing) return { order: existing, inserted: false };
        }

        await assertBranchExists(tx, data.branch_id);
        const business = requireRow(
            await dbGet<{ currency: string }>(tx, QUERIES.GET.BUSINESS),
            "business"
        );

        const [productItems, offers] = await Promise.all([
            data.items.length > 0 ? priceItems(tx, data) : [],
            priceOffers(tx, data),
        ]);
        const freeProductItems = await priceFreeItems(tx, productItems);
        const items = [...productItems, ...freeProductItems, ...offers.items];

        const subtotal = items.reduce((sum, item) => sum + item.total, 0);
        const discount = offers.bundles.reduce((sum, bundle) => sum + bundle.discount, 0);
        const total = subtotal - discount + deliveryFee;

        // lock so two simultaneous orders on one branch can never receive the same number
        await dbRun(tx, QUERIES.GET.LOCK_BRANCH_ORDERS, [data.branch_id]);
        const next = requireRow(
            await dbGet<{ next_number: number }>(tx, QUERIES.GET.NEXT_ORDER_NUMBER, [data.branch_id]),
            "order number"
        );

        orderLog("db.insert.attempt", {
            branchId: data.branch_id,
            orderNumber: next.next_number,
            itemCount: items.length,
            offerCount: offers.bundles.length,
            hasPayment: Boolean(data.payment),
            paymentReference: payRef ?? null,
        });
        const order = requireRow(
            await dbGet<OrderRow>(tx, QUERIES.POST.ORDER, [
                newId(),
                data.branch_id,
                next.next_number,
                data.order_type,
                data.customer_name,
                orNull(data.customer_phone),
                orNull(data.customer_email),
                orNull(data.address_line1),
                orNull(data.address_line2),
                orNull(data.city),
                orNull(data.postcode),
                subtotal,
                deliveryFee,
                discount,
                total,
                orNull(data.notes),
                orNull(data.payment?.payment_reference),
            ]),
            "order"
        );

        await insertItems(tx, order.id, items);

        for (const bundle of offers.bundles) {
            await dbRun(tx, QUERIES.POST.ORDER_OFFER, [newId(), order.id, bundle.offerId, bundle.offerName, bundle.discount]);
        }

        if (data.payment) {
            await dbRun(tx, QUERIES.POST.PAYMENT, [
                newId(),
                order.id,
                data.payment.provider,
                orNull(data.payment.payment_reference),
                total,
                business.currency.toUpperCase(),
            ]);
        }

        return { order, inserted: true };
    }).catch((err: unknown) => {
        if (CONFIG.isDevelopment) {
            console.error("[orders] db.transaction.failed", {
                branchId: data.branch_id,
                ...databaseErrorDetails(err),
            });
        }
        throw err;
    });

    if (!result.inserted) return result;

    const created = result.order;
    orderLog("db.insert.committed", {
        branchId: data.branch_id,
        orderId: created.id,
        orderNumber: created.order_number,
        paymentReference: payRef ?? null,
    });

    notifyKdsOfNewOrder(created);
    notifyOrderStatus(created.id, created.status);

    return result;
};

export const insertPaidOrder = async (orderPayload: unknown, paymentIntentId: string): Promise<CreateOrderResponse> => {
    const payload =
        typeof orderPayload === "object" && orderPayload !== null && !Array.isArray(orderPayload)
            ? orderPayload
            : {};
    const data = parseInput(orderCreateSchema, {
        ...payload,
        payment: { provider: "stripe", payment_reference: paymentIntentId },
    });
    const { order } = await insertOrder(data);

    return {
        order_id: order.id,
        order_number: order.order_number,
        subtotal: order.subtotal,
        discount: order.discount,
        total: order.total,
        message: "Order created successfully",
    };
};

const createOrder = async (req: Request, res: Response<CreateOrderResponse>): Promise<void> => {
    const data = parseInput(orderCreateSchema, req.body);
    const { order } = await insertOrder(data);

    res.status(201).json({
        order_id: order.id,
        order_number: order.order_number,
        subtotal: order.subtotal,
        discount: order.discount,
        total: order.total,
        message: "Order created successfully",
    });
};

// ========================================
// UPDATE STATUS
// ========================================

const updateOrderStatus = async (req: Request, res: Response<OrderStatusResponse>): Promise<void> => {
    const data = parseInput(orderStatusUpdateSchema, req.body);

    const updated = await dbGet<OrderStatusResponse>(sql, QUERIES.PATCH.ORDER_STATUS, [data.id, data.status]);

    const order = requireRow(updated, "order");
    notifyOrderStatus(order.id, order.status);

    res.json(order);
};

// ========================================

export default router;
