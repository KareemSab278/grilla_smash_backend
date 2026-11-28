import express from "express";
import type { Request, Response } from "express";
import type Stripe from "stripe";
import { CONFIG } from "../config";
import sql, { dbGet, dbRun } from "../database/db";
import { stripe } from "../payment/payProviders";
import { QUERIES } from "../queries/queries";
import { insertPaidOrder } from "./orders";

const router = express.Router();

type StripeOrderDraft = {
    payment_intent_id: string;
    order_payload: unknown;
    amount: number;
    currency: string;
    order_id: string | null;
};

router.post(
    "/payments/stripe/webhook",
    express.raw({ type: "application/json" }),
    async (req: Request, res: Response): Promise<void> => {
        if (!CONFIG.stripeWebhookSecret) {
            res.status(503).json({ error: "Stripe webhook is not configured" });
            return;
        }

        const signature = req.headers["stripe-signature"];
        if (typeof signature !== "string" || !Buffer.isBuffer(req.body)) {
            res.status(400).json({ error: "Invalid Stripe webhook request" });
            return;
        }

        let event: Stripe.Event;
        try {
            event = stripe.webhooks.constructEvent(req.body, signature, CONFIG.stripeWebhookSecret);
        } catch (error) {
            console.error("[stripe-webhook] signature verification failed", {
                message: error instanceof Error ? error.message : String(error),
            });
            res.status(400).json({ error: "Invalid Stripe webhook signature" });
            return;
        }

        if (event.type !== "payment_intent.succeeded") {
            res.json({ received: true });
            return;
        }

        const paymentIntent = event.data.object as Stripe.PaymentIntent;

        try {
            const draft = await dbGet<StripeOrderDraft>(
                sql,
                QUERIES.GET.STRIPE_ORDER_DRAFT,
                [paymentIntent.id]
            );
            if (!draft) throw new Error("No saved order draft exists for this PaymentIntent");
            if (draft.order_id) {
                res.json({ received: true, order_id: draft.order_id });
                return;
            }
            if (!draft.order_payload) throw new Error("The saved order draft has no payload");
            if (
                paymentIntent.amount_received !== draft.amount ||
                paymentIntent.currency.toUpperCase() !== draft.currency
            ) {
                throw new Error("Payment amount or currency does not match the saved order draft");
            }

            const order = await insertPaidOrder(draft.order_payload, paymentIntent.id);
            await dbRun(sql, QUERIES.PATCH.COMPLETE_STRIPE_ORDER_DRAFT, [paymentIntent.id, order.order_id]);
            res.json({ received: true, order_id: order.order_id });
        } catch (error) {
            console.error("[stripe-webhook] order insertion failed", {
                eventId: event.id,
                paymentIntentId: paymentIntent.id,
                message: error instanceof Error ? error.message : String(error),
            });
            res.status(500).json({ error: "Unable to insert paid order" });
        }
    }
);

export default router;
