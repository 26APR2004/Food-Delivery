import { EventEmitter } from "node:events";
import { previousStatuses, type NextStatus } from "./order-status";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { pool } from "./database/connection";
import type { FastifyInstance } from "fastify";

const menu = [
  { id: "pizza", name: "Tomato Pizza", price: 1299 },
  { id: "pasta", name: "Tomato Pasta", price: 999 },
  { id: "salad", name: "Garden Salad", price: 799 }
];

type CreateOrder = { items: { item_id: string; quantity: number }[] };
type OrderItem = { item_id: string; name: string; quantity: number; unit_price: number };
type Order = { id: string; status: string; total: number; currency: string; items: OrderItem[]; created_at: string };
type OrderRow = { id: string; status: string; total: number; currency: string; created_at: Date };

async function readOrder(id: string, client: PoolClient | typeof pool = pool): Promise<Order | null> {
  const result = await client.query<OrderRow>("SELECT id, status, total, currency, created_at FROM orders WHERE id::text = $1", [id]);
  const row = result.rows[0];
  if (!row) return null;
  const items = await client.query<OrderItem>("SELECT item_id, name, quantity, unit_price FROM order_items WHERE order_id = $1 ORDER BY position", [row.id]);
  return { ...row, created_at: row.created_at.toISOString(), items: items.rows };
}

export function registerOrders(app: FastifyInstance) {
  const updates = new EventEmitter();
  updates.setMaxListeners(0);
  app.get("/api/menu", async () => ({ items: menu, currency: "USD" }));

  app.post<{ Body: CreateOrder }>("/api/orders", {
    schema: {
      body: {
        type: "object", required: ["items"], additionalProperties: false,
        properties: {
          items: {
            type: "array", minItems: 1, maxItems: 50,
            items: {
              type: "object", required: ["item_id", "quantity"], additionalProperties: false,
              properties: {
                item_id: { type: "string", minLength: 1 },
                quantity: { type: "integer", minimum: 1, maximum: 100 }
              }
            }
          }
        }
      }
    }
  }, async (request, reply) => {
    const key = request.headers["idempotency-key"];
    if (typeof key !== "string" || !key.trim() || key.length > 200) {
      return reply.code(400).send({ error: { code: "INVALID_KEY", message: "Provide an Idempotency-Key header of up to 200 characters." } });
    }
    const fingerprint = JSON.stringify(request.body.items.map(item => [item.item_id, item.quantity]));
    const items: OrderItem[] = [];
    for (const entry of request.body.items) {
      const product = menu.find(item => item.id === entry.item_id);
      if (!product) return reply.code(400).send({ error: { code: "UNKNOWN_ITEM", message: `Unknown menu item: ${entry.item_id}` } });
      items.push({ item_id: product.id, name: product.name, quantity: entry.quantity, unit_price: product.price });
    }
    const total = items.reduce((sum, item) => sum + item.unit_price * item.quantity, 0);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const id = randomUUID();
      const inserted = await client.query(
        "INSERT INTO orders (id, idempotency_key, request_fingerprint, status, total, currency) VALUES ($1, $2, $3, 'PLACED', $4, 'USD') ON CONFLICT (idempotency_key) DO NOTHING RETURNING id",
        [id, key, fingerprint, total]
      );
      if (!inserted.rowCount) {
        const previous = await client.query<{ id: string; request_fingerprint: string }>("SELECT id, request_fingerprint FROM orders WHERE idempotency_key = $1", [key]);
        const existing = previous.rows[0];
        if (!existing || existing.request_fingerprint !== fingerprint) {
          await client.query("ROLLBACK");
          return reply.code(409).send({ error: { code: "KEY_CONFLICT", message: "This key was used with a different order." } });
        }
        const order = await readOrder(existing.id, client);
        await client.query("COMMIT");
        return reply.code(200).send(order);
      }
      for (const [position, item] of items.entries()) {
        await client.query("INSERT INTO order_items (order_id, position, item_id, name, quantity, unit_price) VALUES ($1, $2, $3, $4, $5, $6)", [id, position, item.item_id, item.name, item.quantity, item.unit_price]);
      }
      const order = await readOrder(id, client);
      await client.query("COMMIT");
      return reply.code(201).send(order);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  });

  app.post<{ Params: { id: string }; Body: { status: NextStatus } }>("/api/orders/:id/status", {
    schema: {
      body: {
        type: "object", required: ["status"], additionalProperties: false,
        properties: { status: { type: "string", enum: Object.keys(previousStatuses) } }
      }
    }
  }, async (request, reply) => {
    const { id } = request.params;
    const { status } = request.body;
    const updated = await pool.query(
      "UPDATE orders SET status = $2 WHERE id::text = $1 AND status = ANY($3::text[]) RETURNING id",
      [id, status, [...previousStatuses[status]]]
    );
    if (!updated.rowCount) {
      const existing = await readOrder(id);
      if (!existing) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Order not found." } });
      return reply.code(409).send({ error: { code: "INVALID_TRANSITION", message: `Cannot move from ${existing.status} to ${status}.` } });
    }
    const order = await readOrder(id);
    if (order) updates.emit(id, order);
    return order;
  });

  app.get<{ Params: { id: string } }>("/api/orders/:id/track", async (request, reply) => {
    const id = request.params.id;
    const initial = await readOrder(id);
    if (!initial) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Order not found." } });
    reply.hijack();
    const stream = reply.raw;
    stream.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no"
    });
    const send = (order: Order) => {
      if (!stream.destroyed) stream.write(`event: order\ndata: ${JSON.stringify(order)}\n\n`);
    };
    updates.on(id, send);
    send(initial);
    const heartbeat = setInterval(() => { if (!stream.destroyed) stream.write(": heartbeat\n\n"); }, 15000);
    heartbeat.unref();
    stream.on("close", () => {
      clearInterval(heartbeat);
      updates.off(id, send);
    });
  });
  app.get<{ Params: { id: string } }>("/api/orders/:id", async (request, reply) => {
    const order = await readOrder(request.params.id);
    if (!order) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Order not found." } });
    return order;
  });
}


