import type { OrderStatus, UserRole } from '../../common/types.js';
import { Errors } from '../../common/errors.js';

export interface TransitionRule {
  from: OrderStatus;
  to: OrderStatus;
  allowedRoles: UserRole[];
  requiresPaymentSucceeded?: boolean;
}

/**
 * Single authoritative order state transition table.
 * Any transition not present here is rejected with HTTP 409 (INVALID_TRANSITION).
 */
export const ORDER_TRANSITIONS: readonly TransitionRule[] = [
  {
    from: 'PLACED',
    to: 'ACCEPTED',
    allowedRoles: ['restaurant', 'admin'],
    requiresPaymentSucceeded: true,
  },
  {
    from: 'ACCEPTED',
    to: 'READY',
    allowedRoles: ['restaurant', 'admin'],
  },
  {
    from: 'READY',
    to: 'PICKED_UP',
    allowedRoles: ['rider', 'admin'],
  },
  {
    from: 'PICKED_UP',
    to: 'DELIVERED',
    allowedRoles: ['rider', 'admin'],
  },
  // Cancellation rules: customer (or admin) may cancel before PICKED_UP.
  {
    from: 'PLACED',
    to: 'CANCELLED',
    allowedRoles: ['customer', 'admin'],
  },
  {
    from: 'ACCEPTED',
    to: 'CANCELLED',
    allowedRoles: ['customer', 'admin'],
  },
  {
    from: 'READY',
    to: 'CANCELLED',
    allowedRoles: ['customer', 'admin'],
  },
  // After PICKED_UP, ONLY admin may cancel.
  {
    from: 'PICKED_UP',
    to: 'CANCELLED',
    allowedRoles: ['admin'],
  },
] as const;

const TRANSITION_MAP = new Map<string, TransitionRule>(
  ORDER_TRANSITIONS.map((rule) => [`${rule.from}->${rule.to}`, rule])
);

export function getTransitionRule(from: OrderStatus, to: OrderStatus): TransitionRule | undefined {
  return TRANSITION_MAP.get(`${from}->${to}`);
}

export function assertValidTransition(
  from: OrderStatus,
  to: OrderStatus,
  actorRole: UserRole,
  paymentStatus: string
): TransitionRule {
  const rule = getTransitionRule(from, to);
  if (!rule) {
    throw Errors.conflict(
      'INVALID_TRANSITION',
      `Cannot transition order from '${from}' to '${to}'`,
      { from, to }
    );
  }
  if (!rule.allowedRoles.includes(actorRole)) {
    throw Errors.forbidden(
      `Role '${actorRole}' cannot transition order from '${from}' to '${to}'`,
      'TRANSITION_NOT_ALLOWED',
      { from, to, role: actorRole, allowedRoles: rule.allowedRoles }
    );
  }
  if (rule.requiresPaymentSucceeded && paymentStatus !== 'SUCCEEDED') {
    throw Errors.conflict(
      'PAYMENT_REQUIRED',
      `Cannot move order from '${from}' to '${to}' until payment succeeds (current payment_status: '${paymentStatus}')`,
      { from, to, payment_status: paymentStatus }
    );
  }
  return rule;
}

export function getAllowedNextStatuses(from: OrderStatus): OrderStatus[] {
  return ORDER_TRANSITIONS.filter((r) => r.from === from).map((r) => r.to);
}
