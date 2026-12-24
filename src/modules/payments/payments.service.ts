import crypto from 'node:crypto';
import { getConfig } from '../../config.js';
import { withTransaction } from '../../db/pool.js';
import { Errors } from '../../common/errors.js';
import { toOrderDto, type OrderRecord } from '../../common/types.js';
import { publishOrderStatusChange } from '../tracking/tracking.service.js';

export interface ParsedSignatureHeader {
  timestamp: number;
  signature: string;
}

export function parseSignatureHeader(headerValue: string | undefined): ParsedSignatureHeader {
  if (!headerValue || typeof headerValue !== 'string') {
    throw Errors.unauthorized('Missing X-Signature header', 'MISSING_SIGNATURE');
  }

  const parts = headerValue.split(',').map((p) => p.trim());
  let tRaw: string | undefined;
  let v1Raw: string | undefined;

  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key === 't') tRaw = val;
    if (key === 'v1') v1Raw = val;
  }

  if (!tRaw || !v1Raw) {
    throw Errors.unauthorized('Malformed X-Signature header', 'INVALID_SIGNATURE');
  }

  const timestamp = Number(tRaw);
  if (!Number.isInteger(timestamp) || timestamp <= 0) {
    throw Errors.unauthorized('Invalid signature timestamp', 'INVALID_SIGNATURE');
  }

  if (!/^[a-f0-9]+$/i.test(v1Raw)) {
    throw Errors.unauthorized('Invalid signature format', 'INVALID_SIGNATURE');
  }

  return { timestamp, signature: v1Raw.toLowerCase() };
}

export function computeWebhookSignature(secret: string, timestamp: number, rawBody: string | Buffer): string {
  const payload = `${timestamp}.${Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody}`;
  return crypto.createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
}

export function verifyWebhookSignature(
  headerValue: string | undefined,
  rawBody: Buffer,
  nowUnixSeconds = Math.floor(Date.now() / 1000)
): void {
  const config = getConfig();
  const { timestamp, signature } = parseSignatureHeader(headerValue);

  // Replay protection: reject timestamps older than tolerance window (or far in future)
  if (Math.abs(nowUnixSeconds - timestamp) > config.WEBHOOK_TOLERANCE_SECONDS) {
    throw Errors.unauthorized(
      'Webhook timestamp outside tolerance window',
      'SIGNATURE_EXPIRED',
      { tolerance_seconds: config.WEBHOOK_TOLERANCE_SECONDS }
    );
  }

  const expectedHex = computeWebhookSignature(config.WEBHOOK_SECRET, timestamp, rawBody);
  const actualBuf = Buffer.from(signature, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    throw Errors.unauthorized('Invalid webhook signature', 'INVALID_SIGNATURE');
  }
}

export interface PaymentWebhookPayload {
  id: string;
  type: 'payment.succeeded' | 'payment.failed' | string;
  data: {
    order_id: string;
    amount: number;
  };
}

export async function processPaymentWebhook(payload: PaymentWebhookPayload) {
  const txResult = await withTransaction(async (client) => {
    // Check order exists and lock row
    const orderRes = await client.query<OrderRecord>(
      `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
      [payload.data.order_id]
    );

    // First check idempotency so even repeated events for any valid order return 200 immediately
    const existingEvent = await client.query(
      `SELECT 1 FROM payments_events WHERE event_id = $1`,
      [payload.id]
    );
    if (existingEvent.rowCount && existingEvent.rowCount > 0) {
      return { duplicate: true as const, order: null };
    }

    if (orderRes.rowCount === 0) {
      throw Errors.notFound('Order not found for payment webhook', 'ORDER_NOT_FOUND');
    }
    const order = orderRes.rows[0];
    const orderTotal = Number(order.total);
    const webhookAmount = Number(payload.data.amount);

    if (Math.abs(webhookAmount - orderTotal) > 0.001) {
      throw Errors.unprocessable(
        'AMOUNT_MISMATCH',
        `Payment amount ${webhookAmount} does not match order total ${orderTotal}`,
        { expected: orderTotal, received: webhookAmount, order_id: order.id }
      );
    }

    // Atomic insert with unique constraint on event_id
    const insertEvent = await client.query(
      `INSERT INTO payments_events (event_id, order_id, event_type, amount, payload)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING id`,
      [payload.id, order.id, payload.type, webhookAmount, JSON.stringify(payload)]
    );

    if (!insertEvent.rowCount || insertEvent.rowCount === 0) {
      return { duplicate: true as const, order: null };
    }

    let nextPaymentStatus = order.payment_status;
    if (payload.type === 'payment.succeeded') {
      nextPaymentStatus = 'SUCCEEDED';
    } else if (payload.type === 'payment.failed' && order.payment_status !== 'SUCCEEDED') {
      nextPaymentStatus = 'FAILED';
    }

    let updatedOrder = order;
    if (nextPaymentStatus !== order.payment_status) {
      const upd = await client.query<OrderRecord>(
        `UPDATE orders SET payment_status = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [order.id, nextPaymentStatus]
      );
      updatedOrder = upd.rows[0];

      await client.query(
        `INSERT INTO order_events (order_id, actor_id, actor_role, from_status, to_status, metadata)
         VALUES ($1, NULL, 'system', $2, $2, $3::jsonb)`,
        [
          order.id,
          order.status,
          JSON.stringify({
            event: payload.type,
            payment_event_id: payload.id,
            payment_status: nextPaymentStatus,
            amount: webhookAmount,
          }),
        ]
      );
    }

    return {
      duplicate: false as const,
      order: toOrderDto(updatedOrder),
      statusChanged: nextPaymentStatus !== order.payment_status,
    };
  });

  if (!txResult.duplicate && txResult.order && txResult.statusChanged) {
    publishOrderStatusChange(txResult.order, txResult.order.status, {
      event: payload.type,
    }).catch(() => undefined);
  }

  return {
    received: true,
    duplicate: txResult.duplicate,
    ...(txResult.order ? { order_id: txResult.order.id, payment_status: txResult.order.payment_status } : {}),
  };
}
