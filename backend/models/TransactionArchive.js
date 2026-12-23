import db from "../config/database.js";

/**
 * Only finished payments are archived. Anything else can still be changed by
 * confirmation, reconciliation, or compensation jobs that read the full row.
 */
export const ARCHIVABLE_STATUSES = ["completed", "failed", "cancelled"];

const TransactionArchive = {
  /**
   * Move up to `limit` finished transactions created before `cutoff` to cold
   * storage, leaving a summary row behind.
   *
   * Atomic: a row is reduced only if its full copy was stored. Rows locked by
   * another session are skipped, so concurrent runs never archive a row twice.
   *
   * @param {Date} cutoff
   * @param {number} limit
   * @returns {Promise<number>} rows archived; 0 when nothing is left
   */
  async archiveBatch(cutoff, limit) {
    return db.transaction(async (trx) => {
      const ids = await trx("transactions")
        .whereNull("archived_at")
        .whereIn("status", ARCHIVABLE_STATUSES)
        .where("created_at", "<", cutoff)
        .orderBy(["created_at", "id"])
        .limit(limit)
        .forUpdate()
        .skipLocked()
        .pluck("id");

      if (ids.length === 0) return 0;

      // search_vector is derived and stays on the summary row; archived_at is
      // still NULL here. Neither belongs in the payload.
      await trx.raw(
        `INSERT INTO transaction_archives (transaction_id, payload)
         SELECT t.id, to_jsonb(t) - 'search_vector' - 'archived_at'
         FROM transactions AS t
         WHERE t.id = ANY(?)`,
        [ids],
      );

      return trx("transactions")
        .whereIn("id", ids)
        .update({ extra: null, metadata: null, archived_at: trx.fn.now() });
    });
  },

  /**
   * Return `transaction` with the fields that archival moved to cold storage.
   * Rows that are not archived are returned as they are, without a query.
   *
   * @param {Object|undefined} transaction
   * @param {import("knex").Knex.Transaction|null} trx
   */
  async hydrate(transaction, trx = null) {
    if (!transaction?.archived_at) return transaction;

    const archive = await (trx || db)("transaction_archives")
      .where({ transaction_id: transaction.id })
      .first("payload");
    if (!archive) return transaction;

    // A value written after archival is newer than the archived copy.
    return {
      ...transaction,
      extra: transaction.extra ?? archive.payload.extra,
      metadata: transaction.metadata ?? archive.payload.metadata,
    };
  },
};

export default TransactionArchive;
