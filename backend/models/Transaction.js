import db from "../config/database.js";
import TransactionArchive from "./TransactionArchive.js";
import WebhookService from "../services/WebhookService.js";
import { getExplorerLink } from "../utils/explorer.js";
import redis, { recordCacheHit, recordCacheMiss } from "../config/redis.js";


const TTL_TRANSACTION = 5 * 60;  
const TTL_USER_LIST = 2 * 60;  

const CacheKeys = {
  byId: (id) => `txn:id:${id}`,
  byUser: (userId, limit, offset, options) =>
    `txn:user:${userId}:${limit}:${offset}:${JSON.stringify(options)}`,
  byUserPrefix: (userId) => `txn:user:${userId}:*`,
};


const cacheGet = async (key) => {
  try {
    const val = await redis.get(key);
    if (val) { recordCacheHit(); return JSON.parse(val); }
    recordCacheMiss();
    return null;
  } catch { return null; }
};


const cacheSet = async (key, value, ttl) => {
  try {
    await redis.set(key, JSON.stringify(value), { EX: ttl });
  } catch { /* silent fail */ }
};


const cacheDel = async (key) => {
  try { await redis.del(key); } catch { /* silent fail */ }
};
const invalidateUserLists = async (userId) => {
  try {
    const pattern = CacheKeys.byUserPrefix(userId);
    let cursor = 0;
    do {
      const reply = await redis.scan(cursor, { MATCH: pattern, COUNT: 100 });
      cursor = reply.cursor;
      if (reply.keys.length) await redis.del(reply.keys);
    } while (cursor !== 0);
  } catch { /* silent fail */ }
};

const Transaction = {
  async create(transactionData, trx = null) {
    // Validate metadata if provided
    if (transactionData.metadata !== undefined) {
      const metadata = transactionData.metadata;

      if (typeof metadata !== "object" || Array.isArray(metadata)) {
        throw new Error("Metadata must be a valid JSON object");
      }

      const size = Buffer.byteLength(JSON.stringify(metadata), "utf8");
      if (size > 2048) {
        throw new Error("Metadata exceeds 2KB limit");
      }
    }

    // Validate notes if provided
    if (transactionData.notes !== undefined && transactionData.notes !== null) {
      if (typeof transactionData.notes !== "string") {
        throw new Error("Notes must be a string");
      }
      if (transactionData.notes.length > 1000) {
        throw new Error("Notes must be at most 1000 characters");
      }
    }

    const [id] = await (trx || db)("transactions").insert({
      ...transactionData,
      metadata: transactionData.metadata || null
    });

    if (transactionData.user_id) {
      await invalidateUserLists(transactionData.user_id);
    }

    return this.findById(id);
  },

  async findById(id) {
    const cacheKey = CacheKeys.byId(id);
    const cached = await cacheGet(cacheKey);
    if (cached) {
      console.log(`[Cache HIT] ${cacheKey}`);
      return cached;
    }
    console.log(`[Cache MISS] ${cacheKey}`);

    const row = await db("transactions")
      .select(
        "transactions.*",
        "users.email as user_email",
        "users.tag as user_tag",
        "tokens.name as token_name",
        "tokens.symbol as token_symbol",
        "tokens.logo_url as token_logo_url",
        "chains.name as chain_name",
        "chains.symbol as chain_symbol",
        "chains.block_explorer as chain_explorer"
      )
      .leftJoin("users", "transactions.user_id", "users.id")
      .leftJoin("tokens", "transactions.token_id", "tokens.id")
      .leftJoin("chains", "transactions.chain_id", "chains.id")
      .where("transactions.id", id)
      .where("transactions.deleted_at", null)
      .first();
    const transaction = await TransactionArchive.hydrate(row);

    if (transaction) {
      transaction.explorer_link = getExplorerLink(
        transaction.chain_name, transaction.tx_hash, transaction.chain_explorer
      );
      await cacheSet(cacheKey, transaction, TTL_TRANSACTION);
    }
    return transaction;
  },


  async findByIdWithDeleted(id) {
    const row = await db("transactions")
      .select(
        "transactions.*",
        "users.email as user_email",
        "users.tag as user_tag",
        "tokens.name as token_name",
        "tokens.symbol as token_symbol",
        "tokens.logo_url as token_logo_url",
        "chains.name as chain_name",
        "chains.symbol as chain_symbol"
      )
      .leftJoin("users", "transactions.user_id", "users.id")
      .leftJoin("tokens", "transactions.token_id", "tokens.id")
      .leftJoin("chains", "transactions.chain_id", "chains.id")
      .where("transactions.id", id)
      .first();
    const transaction = await TransactionArchive.hydrate(row);

    if (transaction) {
      transaction.explorer_link = getExplorerLink(
        transaction.chain_name,
        transaction.tx_hash,
        transaction.chain_explorer
      );
    }
    return transaction;
  },


  async getAll(limit = 10, offset = 0, metadataSearch = null, options = {}) {
    const { minAmount = null, maxAmount = null, noteSearch = null } = options;

    let query = db("transactions")
      .select(
        "transactions.*",
        "users.email as user_email",
        "users.tag as user_tag",
        "tokens.name as token_name",
        "tokens.symbol as token_symbol",
        "tokens.logo_url as token_logo_url",
        "chains.name as chain_name",
        "chains.symbol as chain_symbol",
        "chains.block_explorer as chain_explorer"
      )
      .leftJoin("users", "transactions.user_id", "users.id")
      .leftJoin("tokens", "transactions.token_id", "tokens.id")
      .leftJoin("chains", "transactions.chain_id", "chains.id")
      .where("transactions.deleted_at", null);

    if (metadataSearch) {
      // Archived rows keep their metadata in cold storage.
      query = query.whereRaw(
        `(transactions.metadata::text ILIKE ? OR EXISTS (
          SELECT 1 FROM transaction_archives
          WHERE transaction_archives.transaction_id = transactions.id
            AND (transaction_archives.payload->'metadata')::text ILIKE ?
        ))`,
        [`%${metadataSearch}%`, `%${metadataSearch}%`]
      );
    }

    if (noteSearch) {
      query = query.where("transactions.notes", "ILIKE", `%${noteSearch}%`);
    }

    if (minAmount !== null) {
      query = query.where("transactions.usd_value", ">=", minAmount);
    }

    if (maxAmount !== null) {
      query = query.where("transactions.usd_value", "<=", maxAmount);
    }

    const transactions = await query
      .limit(limit)
      .offset(offset)
      .orderBy("transactions.created_at", "desc");

    return transactions.map((tx) => ({
      ...tx,
      explorer_link: getExplorerLink(tx.chain_name, tx.tx_hash, tx.chain_explorer),
    }));
  },


  async getByUser(userId, limit = 10, offset = 0, options = {}) {
    const { minAmount = null, maxAmount = null, noteSearch = null } = options;

    const cacheKey = CacheKeys.byUser(userId, limit, offset, options);
    const cached = await cacheGet(cacheKey);
    if (cached) {
      console.log(`[Cache HIT] ${cacheKey}`);
      return cached;
    }
    console.log(`[Cache MISS] ${cacheKey}`);

    let query = db("transactions")
      .select(
        "transactions.*",
        "users.email as user_email",
        "users.tag as user_tag",
        "tokens.name as token_name",
        "tokens.symbol as token_symbol",
        "tokens.logo_url as token_logo_url",
        "chains.name as chain_name",
        "chains.symbol as chain_symbol",
        "chains.block_explorer as chain_explorer"
      )
      .leftJoin("users", "transactions.user_id", "users.id")
      .leftJoin("tokens", "transactions.token_id", "tokens.id")
      .leftJoin("chains", "transactions.chain_id", "chains.id")
      .where("transactions.user_id", userId)
      .where("transactions.deleted_at", null);

    if (noteSearch) {
      query = query.where("transactions.notes", "ILIKE", `%${noteSearch}%`);
    }

    if (minAmount !== null) {
      query = query.where("transactions.usd_value", ">=", minAmount);
    }

    if (maxAmount !== null) {
      query = query.where("transactions.usd_value", "<=", maxAmount);
    }

    const transactions = await query
      .limit(limit)
      .offset(offset)
      .orderBy("transactions.created_at", "desc");

    const result = transactions.map((tx) => ({
      ...tx,
      explorer_link: getExplorerLink(tx.chain_name, tx.tx_hash, tx.chain_explorer),
    }));

    await cacheSet(cacheKey, result, TTL_USER_LIST);
    return result;
  },


  async totalDeposit() {
    return await db("transactions")
      .where("status", "completed")
      .where("type", "credit")
      .where("deleted_at", null)
      .sum("usd_value as amount");
  },

  async totalDepositByUser(userId) {
    return await db("transactions")
      .where("status", "completed")
      .where("type", "credit")
      .where("user_id", userId)
      .where("deleted_at", null)
      .sum("usd_value as amount");
  },
  async totalWithdrawal() {
    return await db("transactions")
      .where("status", "completed")
      .where("type", "debit")
      .where("deleted_at", null)
      .sum("usd_value as amount");
  },

  async totalWithdrawalByUser(userId) {
    return await db("transactions")
      .where("user_id", userId)
      .where("status", "completed")
      .where("type", "debit")
      .where("deleted_at", null)
      .sum("usd_value as amount");
  },

async update(id, transactionData, trx = null) {
  const query = trx || db;

  // Fetch old transaction using trx (no cache)
  const oldTransaction = await query("transactions")
    .where({ id })
    .first();

  if (!oldTransaction) {
    throw new Error("Transaction not found");
  }

  if (transactionData.metadata !== undefined) {
    const metadata = transactionData.metadata;

    if (typeof metadata !== "object" || Array.isArray(metadata)) {
      throw new Error("Metadata must be a valid JSON object");
    }

    const size = Buffer.byteLength(JSON.stringify(metadata), "utf8");
    if (size > 2048) {
      throw new Error("Metadata exceeds 2KB limit");
    }
  }

  if (transactionData.notes !== undefined && transactionData.notes !== null) {
    if (typeof transactionData.notes !== "string") {
      throw new Error("Notes must be a string");
    }
    if (transactionData.notes.length > 1000) {
      throw new Error("Notes must be at most 1000 characters");
    }
  }

  await query("transactions")
    .where({ id })
    .update({
      ...transactionData,
      updated_at: db.fn.now(),
    });

  const updatedTransaction = await this.findById(id);

  // Invalidate cache
  await cacheDel(CacheKeys.byId(id));
  if (updatedTransaction?.user_id) {
    await invalidateUserLists(updatedTransaction.user_id);
  }

  // Webhook trigger
  if (
    transactionData.status &&
    oldTransaction.status !== transactionData.status
  ) {
    WebhookService.sendStatusChangeWebhook(
      updatedTransaction,
      oldTransaction.status,
      transactionData.status
    ).catch(console.error);
  }

  return updatedTransaction;
},




  async delete(id) {
     const tx = await this.findById(id);
    const result = await db("transactions")
      .where({ id })
      .update({ deleted_at: db.fn.now() });

    await cacheDel(CacheKeys.byId(id));
    if (tx?.user_id) await invalidateUserLists(tx.user_id);

    return result;
  },


  async restore(id) {
    return await db("transactions")
      .where({ id })
      .update({ deleted_at: null });
  },


  async searchByUser(userId, queryArg, limit = 10, offset = 0, options = {}) {
    const { minAmount = null, maxAmount = null, status = null, from = null, to = null } = options;

    let query = db("transactions")
      .select(
        "transactions.*",
        "users.email as user_email",
        "users.tag as user_tag",
        "tokens.name as token_name",
        "tokens.symbol as token_symbol",
        "tokens.logo_url as token_logo_url",
        "chains.name as chain_name",
        "chains.symbol as chain_symbol",
        "chains.block_explorer as chain_explorer"
      )
      .leftJoin("users", "transactions.user_id", "users.id")
      .leftJoin("tokens", "transactions.token_id", "tokens.id")
      .leftJoin("chains", "transactions.chain_id", "chains.id")
      .where("transactions.user_id", userId)
      .where("transactions.deleted_at", null);

    if (queryArg) {
      query = query.whereRaw("transactions.search_vector @@ websearch_to_tsquery('simple', ?)", [queryArg]);
    }

    if (status) query = query.where("transactions.status", status);
    if (from) query = query.where("transactions.created_at", ">=", from);
    if (to) query = query.where("transactions.created_at", "<=", to);
    if (minAmount !== null) query = query.where("transactions.usd_value", ">=", minAmount);
    if (maxAmount !== null) query = query.where("transactions.usd_value", "<=", maxAmount);

    const countQuery = db("transactions")
      .count("* as total")
      .where("transactions.user_id", userId)
      .where("transactions.deleted_at", null);
      
    if (queryArg) countQuery.whereRaw("transactions.search_vector @@ websearch_to_tsquery('simple', ?)", [queryArg]);
    if (status) countQuery.where("transactions.status", status);
    if (from) countQuery.where("transactions.created_at", ">=", from);
    if (to) countQuery.where("transactions.created_at", "<=", to);
    if (minAmount !== null) countQuery.where("transactions.usd_value", ">=", minAmount);
    if (maxAmount !== null) countQuery.where("transactions.usd_value", "<=", maxAmount);

    query = query.limit(limit).offset(offset);
    if (queryArg) {
      query = query.orderByRaw("ts_rank(transactions.search_vector, websearch_to_tsquery('simple', ?)) DESC", [queryArg]);
    } else {
      query = query.orderBy("transactions.created_at", "desc");
    }

    const [totalResult, transactions] = await Promise.all([
      countQuery.first(),
      query
    ]);

    const result = transactions.map((tx) => ({
      ...tx,
      explorer_link: getExplorerLink(tx.chain_name, tx.tx_hash, tx.chain_explorer),
    }));

    return {
      data: result,
      total: totalResult ? parseInt(totalResult.total, 10) : 0
    };
  },

  async getForExport(userId, options = {}) {
    const { from = null, to = null, status = null, chain = null, token = null, limit = null } = options;

    let query = db("transactions")
      .select(
        "transactions.*",
        "tokens.name as token_name",
        "tokens.symbol as token_symbol",
        "chains.name as chain_name",
        "chains.symbol as chain_symbol"
      )
      .leftJoin("tokens", "transactions.token_id", "tokens.id")
      .leftJoin("chains", "transactions.chain_id", "chains.id")
      .where("transactions.user_id", userId)
      .where("transactions.deleted_at", null)
      .orderBy("transactions.created_at", "desc");

    if (status) query = query.where("transactions.status", status);
    if (from) query = query.where("transactions.created_at", ">=", from);
    if (to) query = query.where("transactions.created_at", "<=", to);
    if (chain) {
      query = query.where((qb) =>
        qb.where("chains.symbol", "ilike", chain).orWhere("chains.name", "ilike", chain)
      );
    }
    if (token) {
      query = query.where((qb) =>
        qb.where("tokens.symbol", "ilike", token).orWhere("tokens.name", "ilike", token)
      );
    }
    if (limit) query = query.limit(limit);

    return await query;
  },

  async getByBatchId(batchId) {
    return await db("transactions")
      .select(
        "transactions.*",
        "users.email as user_email",
        "users.tag as user_tag",
        "tokens.name as token_name",
        "tokens.symbol as token_symbol",
        "tokens.logo_url as token_logo_url",
        "chains.name as chain_name",
        "chains.symbol as chain_symbol"
      )
      .leftJoin("users", "transactions.user_id", "users.id")
      .leftJoin("tokens", "transactions.token_id", "tokens.id")
      .leftJoin("chains", "transactions.chain_id", "chains.id")
      .where("transactions.batch_id", batchId)
      .orderBy("transactions.batch_item_index", "asc");
  },

  async getByTag(userId, options = {}) {
    const {
      limit = 20,
      offset = 0,
      from = null,
      to = null,
      type = null,
      minAmount = null,
      maxAmount = null,
      sortBy = "created_at",
      sortOrder = "desc",
      noteSearch = null,
    } = options;

    let query = db("transactions")
      .select(
        "transactions.*",
        "users.email as user_email",
        "users.tag as user_tag",
        "tokens.name as token_name",
        "tokens.symbol as token_symbol",
        "tokens.logo_url as token_logo_url",
        "chains.name as chain_name",
        "chains.symbol as chain_symbol",
        "chains.block_explorer as chain_explorer"
      )
      .leftJoin("users", "transactions.user_id", "users.id")
      .leftJoin("tokens", "transactions.token_id", "tokens.id")
      .leftJoin("chains", "transactions.chain_id", "chains.id")
      .where("transactions.user_id", userId)
      .where("transactions.deleted_at", null);

    if (noteSearch) {
      query = query.where("transactions.notes", "ILIKE", `%${noteSearch}%`);
    }

    if (from) {
      query = query.where("transactions.created_at", ">=", from);
    }

    if (to) {
      query = query.where("transactions.created_at", "<=", to);
    }

    if (type) {
      query = query.where("transactions.type", type);
    }

    if (minAmount !== null) {
      query = query.where("transactions.usd_value", ">=", minAmount);
    }

    if (maxAmount !== null) {
      query = query.where("transactions.usd_value", "<=", maxAmount);
    }

    const allowedSortFields = ["created_at", "amount", "usd_value", "type", "status"];
    const sanitizedSortBy = allowedSortFields.includes(sortBy) ? sortBy : "created_at";
    const sanitizedSortOrder = sortOrder === "asc" ? "asc" : "desc";

    const transactions = await query
      .orderBy(`transactions.${sanitizedSortBy}`, sanitizedSortOrder)
      .limit(limit)
      .offset(offset);

    return transactions.map((tx) => ({
      ...tx,
      explorer_link: getExplorerLink(tx.chain_name, tx.tx_hash, tx.chain_explorer),
    }));
  },


  /**
   * Find a transaction by its idempotency key.
   *
   * @param {string} key
   * @param {import("knex").Knex.Transaction|null} trx
   * @returns {Promise<Object|undefined>}
   */
  async findByIdempotencyKey(key, trx = null) {
    const query = trx || db;
    const row = await query("transactions").where({ idempotency_key: key }).first();
    return TransactionArchive.hydrate(row, trx);
  },

  /**
   * Find the most recent payment transaction whose `extra` JSON contains a
   * matching fingerprint, created within `windowMs` milliseconds ago, and
   * currently pending or completed.
   *
   * @param {string} fingerprint - SHA-256 hex fingerprint
   * @param {number} windowMs    - Look-back window in milliseconds
   * @returns {Promise<Object|undefined>}
   */
  async findByFingerprint(fingerprint, windowMs) {
    const windowStart = new Date(Date.now() - windowMs).toISOString();
    return await db("transactions")
      .where("fingerprint", fingerprint)
      .whereIn("status", ["pending", "completed"])
      .where("type", "payment")
      .where("created_at", ">=", windowStart)
      .whereNull("deleted_at")
      .orderBy("created_at", "desc")
      .first();
  },

  /**
   * Same as findByFingerprint but acquires a row-level lock (SELECT ... FOR UPDATE)
   * so concurrent callers serialize. Must be called inside an open `trx`.
   *
   * @param {string} fingerprint
   * @param {number} windowMs
   * @param {import("knex").Knex.Transaction} trx
   * @returns {Promise<Object|undefined>}
   */
  async findByFingerprintForUpdate(fingerprint, windowMs, trx) {
    const windowStart = new Date(Date.now() - windowMs).toISOString();
    return await trx("transactions")
      .where("fingerprint", fingerprint)
      .whereIn("status", ["pending", "completed"])
      .where("type", "payment")
      .where("created_at", ">=", windowStart)
      .whereNull("deleted_at")
      .orderBy("created_at", "desc")
      .forUpdate()
      .first();
  },

  async countByTag(userId, options = {}) {
    const { from = null, to = null, type = null, minAmount = null, maxAmount = null, noteSearch = null } = options;

    let query = db("transactions")
      .where("transactions.user_id", userId)
      .where("transactions.deleted_at", null)
      .count("* as total");

    if (noteSearch) {
      query = query.where("transactions.notes", "ILIKE", `%${noteSearch}%`);
    }

    if (from) {
      query = query.where("transactions.created_at", ">=", from);
    }

    if (to) {
      query = query.where("transactions.created_at", "<=", to);
    }

    if (type) {
      query = query.where("transactions.type", type);
    }

    if (minAmount !== null) {
      query = query.where("transactions.usd_value", ">=", minAmount);
    }

    if (maxAmount !== null) {
      query = query.where("transactions.usd_value", "<=", maxAmount);
    }

    const result = await query.first();
    return result ? result.total : 0;
  },
};

export default Transaction;
