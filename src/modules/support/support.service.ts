import { getConfig } from '../../config.js';
import { getPool } from '../../db/pool.js';
import { toOrderDto, type AuthUser, type OrderRecord } from '../../common/types.js';
import { getOrderEvents } from '../orders/orders.service.js';
import { computeOrderEta, getRiderLocationFromRedis } from '../tracking/tracking.service.js';
import { classifyOrderDelay } from './support.delay.js';

const SYSTEM_PROMPT = `You are the Tomato Live order support assistant.
Answer ONLY from the tool results provided to you.
Never invent, guess, or fabricate an order status, ETA, rider location, or payment state.
If required data is missing or a tool reports an error, clearly say so.`;

const ANTHROPIC_TOOLS = [
  {
    name: 'get_order',
    description: 'Fetch the current details of an order belonging to the authenticated customer.',
    input_schema: {
      type: 'object',
      properties: {
        order_id: { type: 'string', description: 'UUID of the order' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'get_order_events',
    description: 'Fetch the chronological status event history of an order belonging to the authenticated customer.',
    input_schema: {
      type: 'object',
      properties: {
        order_id: { type: 'string', description: 'UUID of the order' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'get_rider_location_and_eta',
    description: 'Fetch the assigned rider live coordinates and current ETA for an order belonging to the authenticated customer.',
    input_schema: {
      type: 'object',
      properties: {
        order_id: { type: 'string', description: 'UUID of the order' },
      },
      required: ['order_id'],
    },
  },
];

/**
 * Authorization is enforced STRICTLY in the tool layer, never solely in the prompt.
 */
async function loadAuthorizedOrder(user: AuthUser, orderId: string): Promise<OrderRecord | null> {
  const pool = getPool();
  const res = await pool.query<OrderRecord>('SELECT * FROM orders WHERE id = $1', [orderId]);
  if (res.rowCount === 0) return null;
  const order = res.rows[0];
  if (user.role !== 'admin' && order.customer_id !== user.id) {
    return null;
  }
  return order;
}

export async function toolGetOrder(user: AuthUser, orderId: string) {
  const order = await loadAuthorizedOrder(user, orderId);
  if (!order) {
    return { found: false, error: 'Order not found or you do not have access to it.' };
  }
  return { found: true, order: toOrderDto(order) };
}

export async function toolGetOrderEvents(user: AuthUser, orderId: string) {
  const order = await loadAuthorizedOrder(user, orderId);
  if (!order) {
    return { found: false, error: 'Order not found or you do not have access to it.' };
  }
  const events = await getOrderEvents(orderId);
  return { found: true, order_id: orderId, events };
}

export async function toolGetRiderLocationAndEta(user: AuthUser, orderId: string) {
  const order = await loadAuthorizedOrder(user, orderId);
  if (!order) {
    return { found: false, error: 'Order not found or you do not have access to it.' };
  }
  if (!order.rider_id) {
    return {
      found: true,
      order_id: orderId,
      rider_assigned: false,
      rider_location: null,
      eta: null,
    };
  }
  const dto = toOrderDto(order);
  const location = await getRiderLocationFromRedis(order.rider_id);
  const eta = computeOrderEta(dto, location);
  return {
    found: true,
    order_id: orderId,
    rider_assigned: true,
    rider_id: order.rider_id,
    rider_location: location,
    eta,
  };
}

async function executeTool(user: AuthUser, name: string, input: Record<string, unknown>) {
  const orderId = typeof input.order_id === 'string' ? input.order_id : '';
  if (!orderId) {
    return { found: false, error: 'Missing order_id parameter.' };
  }
  switch (name) {
    case 'get_order':
      return toolGetOrder(user, orderId);
    case 'get_order_events':
      return toolGetOrderEvents(user, orderId);
    case 'get_rider_location_and_eta':
      return toolGetRiderLocationAndEta(user, orderId);
    default:
      return { error: `Unknown tool: ${name}` };
  }
}

interface AnthropicContentBlock {
  type: 'text' | 'tool_use';
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
}

interface AnthropicResponse {
  stop_reason?: string;
  content: AnthropicContentBlock[];
}

async function askAnthropic(
  user: AuthUser,
  question: string,
  orderId?: string
): Promise<{ answer: string; mode: 'anthropic'; tools_used: string[] }> {
  const config = getConfig();
  const userMessage = orderId
    ? `Order ID: ${orderId}\nQuestion: ${question}`
    : question;

  const messages: Array<{ role: 'user' | 'assistant'; content: unknown }> = [
    { role: 'user', content: userMessage },
  ];
  const toolsUsed: string[] = [];

  for (let round = 0; round < 5; round++) {
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': config.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: config.ANTHROPIC_MODEL,
        max_tokens: 600,
        system: SYSTEM_PROMPT,
        tools: ANTHROPIC_TOOLS,
        messages,
      }),
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(`Anthropic API error ${resp.status}: ${errText}`);
    }

    const data = (await resp.json()) as AnthropicResponse;
    messages.push({ role: 'assistant', content: data.content });

    const toolUses = data.content.filter((b) => b.type === 'tool_use');
    if (toolUses.length === 0) {
      const text = data.content
        .filter((b) => b.type === 'text' && b.text)
        .map((b) => b.text)
        .join('\n')
        .trim();
      return {
        answer: text || 'I could not find enough data to answer your question.',
        mode: 'anthropic',
        tools_used: toolsUsed,
      };
    }

    const toolResults = [];
    for (const tool of toolUses) {
      const name = tool.name ?? '';
      toolsUsed.push(name);
      const output = await executeTool(user, name, tool.input ?? {});
      toolResults.push({
        type: 'tool_result',
        tool_use_id: tool.id,
        content: JSON.stringify(output),
      });
    }
    messages.push({ role: 'user', content: toolResults });
  }

  return {
    answer: 'Unable to complete the request within the allowed tool steps.',
    mode: 'anthropic',
    tools_used: toolsUsed,
  };
}

/**
 * Deterministic fallback when ANTHROPIC_API_KEY is unset.
 * Uses the exact same ownership-enforced tool functions to stay strictly factual.
 */
async function askDeterministic(user: AuthUser, question: string, orderId?: string) {
  if (!orderId) {
    return {
      answer:
        'Please provide an order_id so I can look up your order status, timeline, rider location, and ETA.',
      mode: 'fallback' as const,
      tools_used: [] as string[],
      data: null,
    };
  }

  const orderRes = await toolGetOrder(user, orderId);
  if (!orderRes.found || !('order' in orderRes) || !orderRes.order) {
    return {
      answer: 'I could not find that order under your account, so I cannot provide details for it.',
      mode: 'fallback' as const,
      tools_used: ['get_order'],
      data: null,
    };
  }

  const order = orderRes.order;
  const eventsRes = await toolGetOrderEvents(user, orderId);
  const events = eventsRes.found && 'events' in eventsRes && eventsRes.events ? eventsRes.events : [];
  const trackingRes = await toolGetRiderLocationAndEta(user, orderId);
  const delay = classifyOrderDelay(order, events);

  const lines: string[] = [
    `Order ${order.id} is currently ${order.status} (payment: ${order.payment_status}, total: $${order.total.toFixed(2)}).`,
  ];

  if (trackingRes.found && 'rider_assigned' in trackingRes && trackingRes.rider_assigned) {
    if (trackingRes.rider_location) {
      lines.push(
        `A rider is assigned and was last seen at (${trackingRes.rider_location.lat.toFixed(5)}, ${trackingRes.rider_location.lng.toFixed(5)}) at ${trackingRes.rider_location.timestamp}.`
      );
    } else {
      lines.push('A rider is assigned, though a live GPS location is currently unavailable.');
    }
    if (trackingRes.eta) {
      const mins = Math.max(1, Math.round(trackingRes.eta.eta_seconds / 60));
      lines.push(
        `Estimated arrival to the ${trackingRes.eta.target} is ~${mins} min (${trackingRes.eta.distance_km} km away, ETA ${trackingRes.eta.eta_at}).`
      );
    }
  } else if (order.status === 'READY') {
    lines.push('No rider has been assigned yet; dispatch is searching for the nearest available rider.');
  } else if (order.status !== 'DELIVERED' && order.status !== 'CANCELLED') {
    lines.push('No rider is assigned yet because the order is not ready for pickup.');
  }

  if (/delay|late|slow|why|wait/i.test(question) || delay.classification !== 'ON_TIME') {
    lines.push(`Delay analysis: ${delay.classification} — ${delay.explanation}`);
  }

  return {
    answer: lines.join(' '),
    mode: 'fallback' as const,
    tools_used: ['get_order', 'get_order_events', 'get_rider_location_and_eta'],
    data: {
      order,
      events_count: events.length,
      rider_location: 'rider_location' in trackingRes ? trackingRes.rider_location : null,
      eta: 'eta' in trackingRes ? trackingRes.eta : null,
      delay_classification: delay,
    },
  };
}

export async function askSupport(user: AuthUser, input: { order_id?: string; question: string }) {
  const config = getConfig();
  if (config.ANTHROPIC_API_KEY && config.ANTHROPIC_API_KEY.trim().length > 0) {
    return askAnthropic(user, input.question, input.order_id);
  }
  return askDeterministic(user, input.question, input.order_id);
}
