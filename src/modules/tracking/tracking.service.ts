import { getRedis, getRedisSubscriber, REDIS_KEYS } from '../../redis/client.js';
import { getPool } from '../../db/pool.js';
import { getConfig } from '../../config.js';
import { calculateEta } from '../../common/geo.js';
import type { EtaInfo, OrderDto, OrderRecord, RiderLocationPoint } from '../../common/types.js';
import { toOrderDto } from '../../common/types.js';

export type TrackingEventType = 'snapshot' | 'status_change' | 'rider_location' | 'eta_update';

export interface TrackingEvent {
  type: TrackingEventType;
  data: Record<string, unknown>;
}

type Listener = (event: TrackingEvent) => void;

const channelListeners = new Map<string, Set<Listener>>();
let subscriberAttached = false;

function ensureSubscriberAttached(): void {
  if (subscriberAttached) return;
  subscriberAttached = true;
  const sub = getRedisSubscriber();
  sub.on('message', (channel: string, message: string) => {
    const listeners = channelListeners.get(channel);
    if (!listeners || listeners.size === 0) return;
    let parsed: TrackingEvent;
    try {
      parsed = JSON.parse(message) as TrackingEvent;
    } catch {
      return;
    }
    for (const listener of listeners) {
      try {
        listener(parsed);
      } catch {
        // Isolate slow/broken listeners
      }
    }
  });
}

export async function subscribeOrderTracking(
  orderId: string,
  listener: Listener
): Promise<() => Promise<void>> {
  ensureSubscriberAttached();
  const channel = REDIS_KEYS.orderTrackChannel(orderId);
  let set = channelListeners.get(channel);
  if (!set) {
    set = new Set();
    channelListeners.set(channel, set);
    await getRedisSubscriber().subscribe(channel);
  }
  set.add(listener);

  return async () => {
    const currentSet = channelListeners.get(channel);
    if (!currentSet) return;
    currentSet.delete(listener);
    if (currentSet.size === 0) {
      channelListeners.delete(channel);
      await getRedisSubscriber().unsubscribe(channel).catch(() => undefined);
    }
  };
}

export async function publishTrackingEvent(orderId: string, event: TrackingEvent): Promise<void> {
  const redis = getRedis();
  const channel = REDIS_KEYS.orderTrackChannel(orderId);
  await redis.publish(channel, JSON.stringify(event));
}

export async function getRiderLocationFromRedis(riderId: string): Promise<RiderLocationPoint | null> {
  const redis = getRedis();
  const meta = await redis.hgetall(REDIS_KEYS.riderMeta(riderId));
  if (!meta || meta.lat === undefined || meta.lng === undefined) {
    return null;
  }
  const lat = Number(meta.lat);
  const lng = Number(meta.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return {
    lat,
    lng,
    heading: meta.heading !== undefined && meta.heading !== '' ? Number(meta.heading) : null,
    speed: meta.speed !== undefined && meta.speed !== '' ? Number(meta.speed) : null,
    status: meta.status === 'ONLINE' ? 'ONLINE' : 'OFFLINE',
    timestamp: meta.updated_at || new Date().toISOString(),
  };
}

export function computeOrderEta(order: OrderDto, riderLocation: RiderLocationPoint | null): EtaInfo | null {
  if (!riderLocation) return null;
  const config = getConfig();
  return calculateEta({
    orderStatus: order.status,
    riderLat: riderLocation.lat,
    riderLng: riderLocation.lng,
    pickupLat: order.pickup_lat,
    pickupLng: order.pickup_lng,
    dropoffLat: order.dropoff_lat,
    dropoffLng: order.dropoff_lng,
    riderSpeedKmh: riderLocation.speed,
    baseSpeedKmh: config.AVG_RIDER_SPEED_KMH,
  });
}

export async function buildOrderSnapshot(orderId: string): Promise<{
  order: OrderDto;
  rider_location: RiderLocationPoint | null;
  eta: EtaInfo | null;
  timestamp: string;
} | null> {
  const pool = getPool();
  const res = await pool.query<OrderRecord>('SELECT * FROM orders WHERE id = $1', [orderId]);
  if (res.rowCount === 0) return null;
  const order = toOrderDto(res.rows[0]);
  const riderLocation = order.rider_id ? await getRiderLocationFromRedis(order.rider_id) : null;
  const eta = computeOrderEta(order, riderLocation);
  return {
    order,
    rider_location: riderLocation,
    eta,
    timestamp: new Date().toISOString(),
  };
}

export async function publishOrderStatusChange(
  order: OrderDto,
  fromStatus: string | null,
  extra: Record<string, unknown> = {}
): Promise<void> {
  const riderLocation = order.rider_id ? await getRiderLocationFromRedis(order.rider_id) : null;
  const eta = computeOrderEta(order, riderLocation);

  await publishTrackingEvent(order.id, {
    type: 'status_change',
    data: {
      order_id: order.id,
      from_status: fromStatus,
      status: order.status,
      rider_id: order.rider_id,
      payment_status: order.payment_status,
      ...extra,
      timestamp: new Date().toISOString(),
    },
  });

  if (eta) {
    await publishTrackingEvent(order.id, {
      type: 'eta_update',
      data: {
        order_id: order.id,
        ...eta,
      },
    });
  }
}
