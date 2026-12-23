import { ethers } from "ethers";
import db from "../config/database.js";

/**
 * Contract indexer event processing with bounded in-line retries and a
 * dead-letter table for events that still fail. Dead-lettered events do not
 * block the chain cursor; they are inspected and replayed via the admin API.
 */

export const INDEXER_DLQ_TABLE = "indexer_dead_letters";
export const DEFAULT_INDEXER_DLQ_MAX_ATTEMPTS = 3;
const MAX_ERROR_LENGTH = 2000;

const TRANSFER_EVENT_SIGNATURE = ethers.id("Transfer(address,address,uint256)");

export const getIndexerDlqMaxAttempts = () => {
  const parsed = Number.parseInt(process.env.INDEXER_DLQ_MAX_ATTEMPTS, 10);
  return Number.isInteger(parsed) && parsed > 0
    ? parsed
    : DEFAULT_INDEXER_DLQ_MAX_ATTEMPTS;
};

const buildEventId = (chain, log) => `${chain}:${log.transactionHash}:${log.index}`;

const serializeLog = (log) => ({
  address: log.address,
  topics: log.topics,
  data: log.data,
  transactionHash: log.transactionHash,
  blockNumber: log.blockNumber,
  index: log.index,
});

const errorMessage = (error) =>
  String(error?.message || error).slice(0, MAX_ERROR_LENGTH);

/**
 * Applies a single contract log to the transactions table.
 * Throws on any failure so callers can retry or dead-letter the event.
 */
export const processContractLog = async (chain, log) => {
  if (log.topics[0] !== TRANSFER_EVENT_SIGNATURE) {
    return null;
  }

  const parsed = ethers.AbiCoder.defaultAbiCoder().decode(
    ["address", "address", "uint256"],
    log.data
  );
  const amount = parsed[2];

  const existing = await db("transactions")
    .where({ tx_hash: log.transactionHash })
    .first();
  if (existing) {
    return null;
  }

  await db("transactions")
    .insert({
      tx_hash: log.transactionHash,
      status: "completed",
      type: "transfer",
      amount: ethers.formatUnits(amount, 18),
      chain_id: chain,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    })
    .onConflict("tx_hash")
    .merge();

  return true;
};

const recordDeadLetter = async (chain, log, error, attempts) => {
  const now = db.fn.now();
  await db(INDEXER_DLQ_TABLE)
    .insert({
      event_id: buildEventId(chain, log),
      chain,
      tx_hash: log.transactionHash,
      log_index: log.index,
      block_number: log.blockNumber ?? null,
      log: JSON.stringify(serializeLog(log)),
      error: errorMessage(error),
      attempts,
      created_at: now,
      updated_at: now,
    })
    .onConflict("event_id")
    .merge({
      error: errorMessage(error),
      attempts: db.raw(`${INDEXER_DLQ_TABLE}.attempts + ?`, [attempts]),
      updated_at: now,
    });
};

/**
 * Processes one log with bounded retries. If every attempt fails, the event is
 * written to the dead-letter table. A failure to write the dead letter is
 * rethrown so the chain cursor does not advance past an unrecorded event.
 *
 * @returns {Promise<"processed" | "dead_lettered">}
 */
export const processContractLogWithDeadLetter = async (
  chain,
  log,
  maxAttempts = getIndexerDlqMaxAttempts()
) => {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await processContractLog(chain, log);
      return "processed";
    } catch (error) {
      lastError = error;
      console.warn(
        `Indexer attempt ${attempt}/${maxAttempts} failed on ${chain} ${log.transactionHash}:`,
        error.message
      );
    }
  }

  await recordDeadLetter(chain, log, lastError, maxAttempts);
  console.error(`☠️ Indexer event dead-lettered on ${chain}: ${log.transactionHash}#${log.index}`);
  return "dead_lettered";
};

export const listIndexerDeadLetters = async ({ chain, limit = 50, offset = 0 } = {}) => {
  const query = db(INDEXER_DLQ_TABLE).orderBy("id", "asc").limit(limit).offset(offset);
  if (chain) {
    query.where({ chain });
  }
  return query;
};

/**
 * Re-processes a single dead-lettered event. The row is removed only after the
 * event is applied successfully; a failed replay keeps the row and records the error.
 *
 * @returns {Promise<{status: "replayed" | "failed" | "not_found", error?: string}>}
 */
export const replayIndexerDeadLetter = async (id) => {
  const row = await db(INDEXER_DLQ_TABLE).where({ id }).first();
  if (!row) {
    return { status: "not_found" };
  }

  const log = typeof row.log === "string" ? JSON.parse(row.log) : row.log;

  try {
    await processContractLog(row.chain, log);
  } catch (error) {
    await db(INDEXER_DLQ_TABLE)
      .where({ id })
      .update({
        error: errorMessage(error),
        attempts: db.raw("attempts + 1"),
        updated_at: db.fn.now(),
      });
    return { status: "failed", error: errorMessage(error) };
  }

  await db(INDEXER_DLQ_TABLE).where({ id }).del();
  return { status: "replayed" };
};
