import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";

test("Stripe order drafts persist one payload per PaymentIntent and can be marked complete", async () => {
    const db = new PGlite();

    try {
        await db.exec("CREATE TABLE orders (id text PRIMARY KEY);");
        await db.exec(await readFile("migrations/20261128_stripe_order_webhook.sql", "utf8"));
        await db.query(
            "INSERT INTO stripe_order_drafts (payment_intent_id, order_payload, amount, currency) VALUES ($1, $2::jsonb, $3, $4)",
            ["pi_test", JSON.stringify({ branch_id: "branch", items: [] }), 1250, "GBP"]
        );
        await db.query("INSERT INTO orders (id) VALUES ($1)", ["order_test"]);
        await db.query(
            "UPDATE stripe_order_drafts SET order_payload = NULL, order_id = $2 WHERE payment_intent_id = $1",
            ["pi_test", "order_test"]
        );

        const { rows } = await db.query<{
            order_payload: unknown;
            amount: number;
            currency: string;
            order_id: string;
        }>("SELECT order_payload, amount, currency, order_id FROM stripe_order_drafts WHERE payment_intent_id = $1", ["pi_test"]);
        assert.deepEqual(rows, [{ order_payload: null, amount: 1250, currency: "GBP", order_id: "order_test" }]);
        await assert.rejects(
            db.query(
                "INSERT INTO stripe_order_drafts (payment_intent_id, order_payload, amount, currency) VALUES ($1, $2::jsonb, $3, $4)",
                ["pi_test", JSON.stringify({}), 1250, "GBP"]
            )
        );
    } finally {
        await db.close();
    }
});
