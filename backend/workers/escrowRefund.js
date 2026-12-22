import { Queue, Worker } from "bullmq";
import { redisConnection } from "../config/redis.js";
import { buildJobOptions } from "../queues/queueDefaults.js";
import EscrowService from "../services/EscrowService.js";
import SorobanEscrowClient from "../services/SorobanEscrowClient.js";
import attachRedisErrorAlert from "../utils/bullmqAlerts.js";

const QUEUE_NAME = "escrow-refund";
const DEFAULT_INTERVAL_MS = 60_000;

export const processEscrowRefunds = () => EscrowService.sweepExpiredEscrows();

export const escrowRefundQueue = redisConnection
  ? new Queue(QUEUE_NAME, {
      connection: redisConnection,
      // The next sweep is the retry.
      defaultJobOptions: buildJobOptions({ attempts: 1, removeOnComplete: { count: 50 } }),
    })
  : null;
attachRedisErrorAlert(escrowRefundQueue, "escrow-refund-queue");

export const escrowRefundWorker = redisConnection
  ? new Worker(QUEUE_NAME, processEscrowRefunds, {
      connection: redisConnection,
      concurrency: 1, // refunds share the keeper account's sequence number
    })
  : null;
attachRedisErrorAlert(escrowRefundWorker, "escrow-refund-worker");

escrowRefundWorker?.on("failed", (job, err) => {
  console.error(`Escrow refund sweep ${job?.id} failed:`, err.message);
});

/** Schedule the periodic sweep of expired escrows. */
export async function registerEscrowRefundJob() {
  if (!escrowRefundQueue) return;
  if (!SorobanEscrowClient.isConfigured()) {
    console.warn("Escrow refund sweep disabled: Soroban escrow settings are missing (see .env.example)");
    return;
  }
  const every = Number(process.env.ESCROW_SWEEP_INTERVAL_MS) || DEFAULT_INTERVAL_MS;
  await escrowRefundQueue.add("sweep-expired-escrows", {}, { repeat: { every } });
}
