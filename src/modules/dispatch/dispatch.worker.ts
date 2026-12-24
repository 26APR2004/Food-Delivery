import { Worker } from 'bullmq';
import { getConfig } from '../../config.js';
import { createRedisConnection } from '../../redis/client.js';
import { sweepOfflineRiders } from '../riders/riders.service.js';
import {
  DISPATCH_QUEUE_NAME,
  OFFER_EXPIRY_QUEUE_NAME,
  type DispatchJobData,
  type OfferExpiryJobData,
} from './dispatch.queue.js';
import { dispatchOrder, expireOffer, reconcileStuckOrders } from './dispatch.service.js';

export interface WorkerHandle {
  dispatchWorker: Worker<DispatchJobData>;
  expiryWorker: Worker<OfferExpiryJobData>;
  stop: () => Promise<void>;
}

export function startDispatchWorkers(options: { enableTimers?: boolean } = {}): WorkerHandle {
  const config = getConfig();
  const enableTimers = options.enableTimers ?? true;

  const dispatchWorker = new Worker<DispatchJobData>(
    DISPATCH_QUEUE_NAME,
    async (job) => {
      const result = await dispatchOrder(job.data.orderId, {
        attempt: job.data.attempt ?? 0,
        scheduleExpiry: true,
        scheduleRetry: true,
      });
      if (result.status === 'OFFER_CREATED') {
        console.log(
          `[dispatch] offer=${result.offerId} order=${result.orderId} rider=${result.riderId} dist=${result.distanceM}m batched=${result.batched}`
        );
      } else if (result.status === 'NO_RIDER_AVAILABLE') {
        console.log(
          `[dispatch] no rider for order=${result.orderId} attempt=${result.attempt}, retry in ${result.nextRetryMs}ms`
        );
      }
      return result;
    },
    {
      connection: createRedisConnection('worker-dispatch'),
      concurrency: 10,
    }
  );

  const expiryWorker = new Worker<OfferExpiryJobData>(
    OFFER_EXPIRY_QUEUE_NAME,
    async (job) => {
      const result = await expireOffer(job.data.offerId, { enqueueNext: true });
      if (result.expired) {
        console.log(`[expiry] expired offer=${job.data.offerId} order=${job.data.orderId}`);
      }
      return result;
    },
    {
      connection: createRedisConnection('worker-expiry'),
      concurrency: 10,
    }
  );

  dispatchWorker.on('failed', (job, err) => {
    console.error(`[dispatch] job ${job?.id} failed:`, err.message);
  });

  expiryWorker.on('failed', (job, err) => {
    console.error(`[expiry] job ${job?.id} failed:`, err.message);
  });

  let sweeperTimer: NodeJS.Timeout | null = null;
  let reconcilerTimer: NodeJS.Timeout | null = null;
  let sweeperRunning = false;
  let reconcilerRunning = false;

  if (enableTimers) {
    sweeperTimer = setInterval(async () => {
      if (sweeperRunning) return;
      sweeperRunning = true;
      try {
        const offline = await sweepOfflineRiders();
        if (offline.length > 0) {
          console.log(`[sweeper] marked ${offline.length} riders OFFLINE`);
        }
      } catch (err) {
        console.error('[sweeper] error:', (err as Error).message);
      } finally {
        sweeperRunning = false;
      }
    }, config.SWEEPER_INTERVAL_MS);

    reconcilerTimer = setInterval(async () => {
      if (reconcilerRunning) return;
      reconcilerRunning = true;
      try {
        const res = await reconcileStuckOrders();
        if (res.expiredOffers > 0 || res.redispatchedOrders > 0) {
          console.log(
            `[reconciler] expired=${res.expiredOffers} redispatched=${res.redispatchedOrders}`
          );
        }
      } catch (err) {
        console.error('[reconciler] error:', (err as Error).message);
      } finally {
        reconcilerRunning = false;
      }
    }, config.RECONCILER_INTERVAL_MS);
  }

  return {
    dispatchWorker,
    expiryWorker,
    stop: async () => {
      if (sweeperTimer) clearInterval(sweeperTimer);
      if (reconcilerTimer) clearInterval(reconcilerTimer);
      await Promise.all([dispatchWorker.close(), expiryWorker.close()]);
    },
  };
}
