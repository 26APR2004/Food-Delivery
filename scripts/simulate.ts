import crypto from 'node:crypto';
import 'dotenv/config';

const BASE_URL = process.env.API_URL ?? 'http://localhost:3000';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const RIDER_COUNT = Number(process.env.SIM_RIDERS ?? 100);
const RESTAURANT_COUNT = Number(process.env.SIM_RESTAURANTS ?? 15);
const CUSTOMER_COUNT = Number(process.env.SIM_CUSTOMERS ?? 50);
const ORDER_COUNT = Number(process.env.SIM_ORDERS ?? 300);
const DURATION_SECONDS = Number(process.env.SIM_DURATION_SECONDS ?? 120);
const RIDER_CAPACITY = Number(process.env.SIM_RIDER_CAPACITY ?? 2);

const CENTER = { lat: 12.9716, lng: 77.5946 };

function signWebhook(rawBody: string): string {
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${rawBody}`, 'utf8').digest('hex');
  return `t=${t},v1=${v1}`;
}

async function apiJson<T = Record<string, unknown>>(
  path: string,
  opts: { method?: string; token?: string; headers?: Record<string, string>; body?: unknown } = {}
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {
    ...(opts.headers ?? {}),
  };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  let bodyStr: string | undefined;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    bodyStr = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
  }

  const res = await fetch(`${BASE_URL}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: bodyStr,
  });
  const data = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, data };
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  console.log(
    `[sim] Starting simulation against ${BASE_URL}: ${RIDER_COUNT} riders, ${ORDER_COUNT} orders over ${DURATION_SECONDS}s`
  );

  // 1. Provision actors
  const actorsRes = await apiJson<{
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  }>('/api/eval/actors', {
    method: 'POST',
    body: {
      riders: RIDER_COUNT,
      restaurants: RESTAURANT_COUNT,
      customers: CUSTOMER_COUNT,
      near: CENTER,
      rider_capacity: RIDER_CAPACITY,
    },
  });

  if (actorsRes.status !== 201) {
    throw new Error(`Failed to provision eval actors (${actorsRes.status}): ${JSON.stringify(actorsRes.data)}`);
  }

  const { riders, restaurants, customers } = actorsRes.data;
  const riderState = riders.map((r) => ({
    ...r,
    lat: CENTER.lat + (Math.random() - 0.5) * 0.03,
    lng: CENTER.lng + (Math.random() - 0.5) * 0.03,
    dLat: (Math.random() - 0.5) * 0.001,
    dLng: (Math.random() - 0.5) * 0.001,
    activeOrders: 0,
  }));

  let running = true;
  let totalPings = 0;
  let acceptedOffers = 0;
  let expiredOrRejectedAccepts = 0;
  let doubleAssignmentErrors = 0;
  let capacityViolations = 0;
  const orderReadyAt = new Map<string, number>();
  const orderAssignedAt = new Map<string, number>();
  const orderAssignedRider = new Map<string, string>();
  const createdOrderIds: string[] = [];

  // 2. Moving riders loop (ping every 5s + poll/accept offers + deliver orders quickly)
  const riderLoop = async (rs: (typeof riderState)[number]) => {
    const myOrders: string[] = [];
    while (running) {
      rs.lat += rs.dLat;
      rs.lng += rs.dLng;
      // Bounce within ~3km box
      if (Math.abs(rs.lat - CENTER.lat) > 0.03) rs.dLat *= -1;
      if (Math.abs(rs.lng - CENTER.lng) > 0.03) rs.dLng *= -1;

      const ping = await apiJson(`/api/riders/${rs.id}/location`, {
        method: 'POST',
        token: rs.token,
        body: { lat: Number(rs.lat.toFixed(6)), lng: Number(rs.lng.toFixed(6)), speed: 22 },
      });
      if (ping.status === 200) totalPings++;

      // Check pending offers
      const offersRes = await apiJson<{ offers: Array<{ offer_id: string; order_id: string }> }>(
        `/api/riders/${rs.id}/offers`,
        { token: rs.token }
      );
      if (offersRes.status === 200 && offersRes.data.offers) {
        for (const offer of offersRes.data.offers) {
          const acc = await apiJson(`/api/riders/${rs.id}/offers/${offer.offer_id}/accept`, {
            method: 'POST',
            token: rs.token,
          });
          if (acc.status === 200) {
            acceptedOffers++;
            const existing = orderAssignedRider.get(offer.order_id);
            if (existing && existing !== rs.id) {
              doubleAssignmentErrors++;
            }
            orderAssignedRider.set(offer.order_id, rs.id);
            orderAssignedAt.set(offer.order_id, Date.now());
            myOrders.push(offer.order_id);
            if (myOrders.length > rs.capacity) {
              capacityViolations++;
            }
          } else {
            expiredOrRejectedAccepts++;
          }
        }
      }

      // Progress accepted orders to PICKED_UP then DELIVERED to recycle capacity
      if (myOrders.length > 0) {
        const oid = myOrders.shift()!;
        await apiJson(`/api/orders/${oid}/status`, {
          method: 'POST',
          token: rs.token,
          body: { status: 'PICKED_UP' },
        });
        await apiJson(`/api/orders/${oid}/status`, {
          method: 'POST',
          token: rs.token,
          body: { status: 'DELIVERED' },
        });
      }

      await sleep(5000);
    }
  };

  const riderPromises = riderState.map((rs, idx) =>
    sleep(idx * 30).then(() => riderLoop(rs))
  );

  // 3. Order generator over DURATION_SECONDS
  const intervalMs = Math.max(50, Math.floor((DURATION_SECONDS * 1000) / ORDER_COUNT));
  const createOrderFlow = async (i: number) => {
    const customer = customers[i % customers.length];
    const restaurant = restaurants[i % restaurants.length];
    const total = Number((15 + Math.random() * 35).toFixed(2));

    const ord = await apiJson<{ id: string }>('/api/orders', {
      method: 'POST',
      token: customer.token,
      headers: { 'Idempotency-Key': `sim-${Date.now()}-${i}` },
      body: { restaurant_id: restaurant.id, total },
    });
    if (ord.status !== 201 && ord.status !== 200) return;
    const orderId = ord.data.id;
    createdOrderIds.push(orderId);

    const whBody = JSON.stringify({
      id: `sim-evt-${orderId}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: total },
    });
    await apiJson('/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': signWebhook(whBody), 'Content-Type': 'application/json' },
      body: whBody,
    });

    await apiJson(`/api/orders/${orderId}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'ACCEPTED' },
    });
    const ready = await apiJson(`/api/orders/${orderId}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'READY' },
    });
    if (ready.status === 200) {
      orderReadyAt.set(orderId, Date.now());
    }
  };

  const orderTasks: Promise<void>[] = [];
  for (let i = 0; i < ORDER_COUNT; i++) {
    orderTasks.push(createOrderFlow(i));
    await sleep(intervalMs);
  }
  await Promise.all(orderTasks);

  // Give dispatch & riders a short drain window to finish remaining assignments
  console.log('[sim] All orders submitted. Waiting 15s for final assignments...');
  await sleep(15000);
  running = false;
  await Promise.all(riderPromises);

  // Compute assignment latency stats
  const latenciesMs: number[] = [];
  for (const [oid, assignedMs] of orderAssignedAt.entries()) {
    const readyMs = orderReadyAt.get(oid);
    if (readyMs) latenciesMs.push(Math.max(0, assignedMs - readyMs));
  }
  const avgAssignSec =
    latenciesMs.length > 0
      ? (latenciesMs.reduce((a, b) => a + b, 0) / latenciesMs.length / 1000).toFixed(2)
      : 'n/a';

  console.log('\n=== Tomato Live Simulation Summary ===');
  console.log(`Orders created:           ${createdOrderIds.length}`);
  console.log(`Orders assigned:          ${orderAssignedAt.size}`);
  console.log(`Rider location pings:     ${totalPings}`);
  console.log(`Offers accepted:          ${acceptedOffers}`);
  console.log(`Expired/rejected accepts: ${expiredOrRejectedAccepts}`);
  console.log(`Avg time to assignment:   ${avgAssignSec}s`);
  console.log(`Double assignments:       ${doubleAssignmentErrors}`);
  console.log(`Capacity violations:      ${capacityViolations}`);

  if (doubleAssignmentErrors > 0 || capacityViolations > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[sim] fatal error:', err);
  process.exit(1);
});
