import { Worker } from "bullmq";
import { redisConnection } from "../config/redis.js";
import TransactionArchive from "../models/TransactionArchive.js";
import attachRedisErrorAlert from "../utils/bullmqAlerts.js";

const DEFAULT_ARCHIVE_AFTER_DAYS = 90;
const DEFAULT_BATCH_SIZE = 500;
const DAY_MS = 24 * 60 * 60 * 1000;

// Fail instead of guessing: a mistyped threshold must not archive recent rows.
function positiveInteger(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return value;
}

/**
 * Archive every finished payment older than PAYMENT_ARCHIVE_AFTER_DAYS.
 * Works in short transactions of PAYMENT_ARCHIVE_BATCH_SIZE rows. Safe to
 * re-run or interrupt: committed batches are not selected again.
 *
 * @param {Date} [now]
 * @returns {Promise<{archived: number, cutoff: string}>}
 */
export async function archiveOldPayments(now = new Date()) {
  const days = positiveInteger("PAYMENT_ARCHIVE_AFTER_DAYS", DEFAULT_ARCHIVE_AFTER_DAYS);
  const batchSize = positiveInteger("PAYMENT_ARCHIVE_BATCH_SIZE", DEFAULT_BATCH_SIZE);
  const cutoff = new Date(now.getTime() - days * DAY_MS);

  let archived = 0;
  let batch;
  do {
    batch = await TransactionArchive.archiveBatch(cutoff, batchSize);
    archived += batch;
  } while (batch > 0);

  console.log(`Payment archival: archived ${archived} payments created before ${cutoff.toISOString()}`);
  return { archived, cutoff: cutoff.toISOString() };
}

export const paymentArchivalWorker = redisConnection
  ? new Worker("payment-archival", () => archiveOldPayments(), {
      connection: redisConnection,
    })
  : null;

attachRedisErrorAlert(paymentArchivalWorker, "payment-archival-worker");

if (paymentArchivalWorker) {
  paymentArchivalWorker.on("failed", (job, err) => {
    console.error(`Payment archival job failed: ${job?.id}`, err.message);
  });
} else {
  console.warn("⚠️ Payment archival worker not available (Redis not connected)");
}
