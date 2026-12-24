import { Queue } from 'bullmq';
import { createRedisConnection } from '../../redis/client.js';

export const DISPATCH_QUEUE_NAME = 'dispatch-orders';
export const OFFER_EXPIRY_QUEUE_NAME = 'offer-expiry';

export interface DispatchJobData {
  orderId: string;
  attempt?: number;
  reason?: string;
}

export interface OfferExpiryJobData {
  offerId: string;
  orderId: string;
}

let dispatchQueue: Queue<DispatchJobData> | null = null;
let offerExpiryQueue: Queue<OfferExpiryJobData> | null = null;

export function getDispatchQueue(): Queue<DispatchJobData> {
  if (!dispatchQueue) {
    dispatchQueue = new Queue<DispatchJobData>(DISPATCH_QUEUE_NAME, {
      connection: createRedisConnection('queue-dispatch'),
      defaultJobOptions: {
        removeOnComplete: { count: 1000 },
        removeOnFail: { count: 1000 },
      },
    });
  }
  return dispatchQueue;
}

export function getOfferExpiryQueue(): Queue<OfferExpiryJobData> {
  if (!offerExpiryQueue) {
    offerExpiryQueue = new Queue<OfferExpiryJobData>(OFFER_EXPIRY_QUEUE_NAME, {
      connection: createRedisConnection('queue-expiry'),
      defaultJobOptions: {
        removeOnComplete: { count: 1000 },
        removeOnFail: { count: 1000 },
      },
    });
  }
  return offerExpiryQueue;
}

export async function enqueueDispatchJob(
  orderId: string,
  opts: { attempt?: number; delayMs?: number; reason?: string; jobId?: string } = {}
): Promise<void> {
  const queue = getDispatchQueue();
  const attempt = opts.attempt ?? 0;
  // Use deterministic jobId when immediate & not retrying to avoid redundant queue floods;
  // if a previous job with same id completed/failed, include timestamp/attempt suffix when needed.
  const jobId = opts.jobId ?? `dispatch-${orderId}-${attempt}-${Date.now()}`;
  await queue.add(
    'dispatch-order',
    { orderId, attempt, reason: opts.reason },
    {
      delay: opts.delayMs ?? 0,
      jobId,
      attempts: 3,
      backoff: { type: 'exponential', delay: 1000 },
    }
  );
}

export async function scheduleOfferExpiryJob(
  offerId: string,
  orderId: string,
  delayMs: number
): Promise<void> {
  const queue = getOfferExpiryQueue();
  await queue.add(
    'expire-offer',
    { offerId, orderId },
    {
      delay: Math.max(0, delayMs),
      jobId: `expire-${offerId}`,
      attempts: 5,
      backoff: { type: 'exponential', delay: 1000 },
    }
  );
}

export async function removeOfferExpiryJob(offerId: string): Promise<void> {
  try {
    const queue = getOfferExpiryQueue();
    const job = await queue.getJob(`expire-${offerId}`);
    if (job) {
      await job.remove();
    }
  } catch {
    // Harmless: expiry handler is idempotent and checks offer status in DB
  }
}

export async function closeQueues(): Promise<void> {
  const tasks: Promise<unknown>[] = [];
  if (dispatchQueue) {
    tasks.push(dispatchQueue.close());
    dispatchQueue = null;
  }
  if (offerExpiryQueue) {
    tasks.push(offerExpiryQueue.close());
    offerExpiryQueue = null;
  }
  await Promise.all(tasks);
}
