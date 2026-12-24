export type UserRole = 'customer' | 'restaurant' | 'rider' | 'admin';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED';

export type OfferStatus = 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'DECLINED' | 'CANCELLED';

export type RiderAvailability = 'ONLINE' | 'OFFLINE';

export interface AuthUser {
  id: string;
  role: UserRole;
  name?: string;
}

export interface OrderItem {
  name: string;
  quantity: number;
  unit_price: number;
}

export interface OrderRecord {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: string | number;
  items: OrderItem[];
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  idempotency_key: string;
  notes: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface OrderDto {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  items: OrderItem[];
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface RiderLocationPoint {
  lat: number;
  lng: number;
  heading?: number | null;
  speed?: number | null;
  status?: RiderAvailability;
  timestamp: string;
}

export interface EtaInfo {
  eta_seconds: number;
  eta_at: string;
  distance_km: number;
  target: 'restaurant' | 'customer';
  speed_kmh: number;
  buffer_seconds: number;
  timestamp: string;
}

export function toOrderDto(row: OrderRecord): OrderDto {
  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    status: row.status,
    payment_status: row.payment_status,
    total: Number(row.total),
    items: Array.isArray(row.items) ? row.items : [],
    pickup_lat: Number(row.pickup_lat),
    pickup_lng: Number(row.pickup_lng),
    dropoff_lat: Number(row.dropoff_lat),
    dropoff_lng: Number(row.dropoff_lng),
    notes: row.notes ?? null,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}
