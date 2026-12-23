import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/app";

test("create, retrieve and retry an order", async () => {
  const app = buildApp();
  try {
    const options = {
      method: "POST" as const,
      url: "/api/orders",
      headers: { "idempotency-key": "order-test" },
      payload: { items: [{ item_id: "pizza", quantity: 2 }] }
    };
    const created = await app.inject(options);
    assert.equal(created.statusCode, 201);
    const order = created.json();
    assert.equal(order.total, 2598);
    assert.equal(order.status, "PLACED");
    const fetched = await app.inject({ method: "GET", url: `/api/orders/${order.id}` });
    assert.equal(fetched.statusCode, 200);
    assert.equal(fetched.json().id, order.id);
    const repeated = await app.inject(options);
    assert.equal(repeated.statusCode, 200);
    assert.equal(repeated.json().id, order.id);
    const conflict = await app.inject({ ...options, payload: { items: [{ item_id: "pasta", quantity: 1 }] } });
    assert.equal(conflict.statusCode, 409);
    const invalid = await app.inject({ ...options, payload: { items: [] } });
    assert.equal(invalid.statusCode, 400);
    const missing = await app.inject({ method: "GET", url: "/api/orders/missing" });
    assert.equal(missing.statusCode, 404);
  } finally {
    await app.close();
  }
});
