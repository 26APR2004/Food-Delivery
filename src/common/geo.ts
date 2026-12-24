import { EtaInfo, OrderStatus } from './types.js';

const EARTH_RADIUS_KM = 6371;

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

export function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  return haversineKm(lat1, lng1, lat2, lng2) * 1000;
}

export function randomPointNear(lat: number, lng: number, maxRadiusMeters = 800): { lat: number; lng: number } {
  const radiusDeg = maxRadiusMeters / 111320;
  const u = Math.random();
  const v = Math.random();
  const w = radiusDeg * Math.sqrt(u);
  const t = 2 * Math.PI * v;
  const dLat = w * Math.sin(t);
  const dLng = (w * Math.cos(t)) / Math.max(Math.cos((lat * Math.PI) / 180), 0.1);
  return {
    lat: Number((lat + dLat).toFixed(6)),
    lng: Number((lng + dLng).toFixed(6)),
  };
}

export function calculateEta(params: {
  orderStatus: OrderStatus;
  riderLat: number;
  riderLng: number;
  pickupLat: number;
  pickupLng: number;
  dropoffLat: number;
  dropoffLng: number;
  riderSpeedKmh?: number | null;
  baseSpeedKmh?: number;
}): EtaInfo | null {
  const {
    orderStatus,
    riderLat,
    riderLng,
    pickupLat,
    pickupLng,
    dropoffLat,
    dropoffLng,
    riderSpeedKmh,
    baseSpeedKmh = 20,
  } = params;

  if (orderStatus === 'DELIVERED' || orderStatus === 'CANCELLED') {
    return null;
  }

  const beforePickup = orderStatus === 'PLACED' || orderStatus === 'ACCEPTED' || orderStatus === 'READY';
  const target: 'restaurant' | 'customer' = beforePickup ? 'restaurant' : 'customer';
  const targetLat = beforePickup ? pickupLat : dropoffLat;
  const targetLng = beforePickup ? pickupLng : dropoffLng;

  const distanceKm = haversineKm(riderLat, riderLng, targetLat, targetLng);

  // Blend recent rider speed with city baseline when available and plausible (5..60 km/h)
  let effectiveSpeed = baseSpeedKmh;
  if (typeof riderSpeedKmh === 'number' && Number.isFinite(riderSpeedKmh) && riderSpeedKmh > 1) {
    const clamped = Math.min(60, Math.max(5, riderSpeedKmh));
    effectiveSpeed = baseSpeedKmh * 0.4 + clamped * 0.6;
  }

  const travelSeconds = (distanceKm / effectiveSpeed) * 3600;
  // Prep/handoff buffer: 3 min before pickup, 2 min at dropoff
  const bufferSeconds = beforePickup ? 180 : 120;
  const etaSeconds = Math.max(30, Math.round(travelSeconds + bufferSeconds));
  const now = Date.now();

  return {
    eta_seconds: etaSeconds,
    eta_at: new Date(now + etaSeconds * 1000).toISOString(),
    distance_km: Number(distanceKm.toFixed(3)),
    target,
    speed_kmh: Number(effectiveSpeed.toFixed(1)),
    buffer_seconds: bufferSeconds,
    timestamp: new Date(now).toISOString(),
  };
}
