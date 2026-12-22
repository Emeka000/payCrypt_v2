import db from "../config/database.js";

/**
 * pending -> funded -> released | cancelled
 *                   -> refunding -> refunded        (expired, swept by the worker)
 *                   -> disputed  -> resolved        (resolution: released | refunded)
 */
export const ESCROW_STATUSES = [
  "pending", "funded", "refunding", "refunded", "released", "cancelled", "disputed", "resolved",
];

// How long a sweep owns an escrow before another one may retry it, for example
// after a crash between submitting the refund and recording it.
export const REFUND_CLAIM_TTL_MS = 10 * 60 * 1000;

const Escrow = {
  async create(data) {
    const [escrow] = await db("escrows").insert(data).returning("*");
    return escrow;
  },

  async findById(id) {
    return db("escrows").where({ id }).first();
  },

  /** Escrows where the user is the depositor, beneficiary, or arbiter. */
  async findByUser(userId, status = null) {
    const query = db("escrows")
      .where((q) => q.where({ depositor_id: userId })
        .orWhere({ beneficiary_id: userId })
        .orWhere({ arbiter_id: userId }))
      .orderBy("created_at", "desc");
    if (status) query.where({ status });
    return query;
  },

  /**
   * Atomically apply `patch` if the escrow is still in one of `from`.
   * @returns {Promise<object|undefined>} the updated row, or undefined if the
   *   escrow had already moved on.
   */
  async transition(id, from, patch) {
    const [escrow] = await db("escrows")
      .where({ id })
      .whereIn("status", from)
      .update({ ...patch, updated_at: db.fn.now() })
      .returning("*");
    return escrow;
  },

  /**
   * Claim expired escrows for refund by moving them to `refunding`, so that
   * concurrent sweeps never work on the same row. An escrow is expired at
   * exactly `expires_at`. Least recently attempted rows come first, so escrows
   * that keep failing cannot starve the others.
   */
  async claimExpired({ now = new Date(), limit = 50 } = {}) {
    const staleBefore = new Date(now.getTime() - REFUND_CLAIM_TTL_MS);
    return db.transaction(async (trx) => {
      const rows = await trx("escrows")
        .select("id")
        .where((q) => q.where({ status: "funded" }).where("expires_at", "<=", now))
        .orWhere((q) => q.where({ status: "refunding" }).where("refund_attempted_at", "<=", staleBefore))
        .orderByRaw("refund_attempted_at asc nulls first, expires_at asc")
        .limit(limit)
        .forUpdate()
        .skipLocked();
      if (rows.length === 0) return [];

      return trx("escrows")
        .whereIn("id", rows.map((row) => row.id))
        .update({ status: "refunding", refund_attempted_at: now, updated_at: trx.fn.now() })
        .returning("*");
    });
  },
};

export default Escrow;
