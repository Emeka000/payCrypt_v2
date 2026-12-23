/**
 * Migration: cold storage for old payments (issue #1089).
 *
 * - `transaction_archives` holds the full row of each archived transaction.
 * - `transactions.archived_at` marks a row that was reduced to its summary.
 *
 * The summary row is never deleted, so disputes, tags, and scheduled payments
 * that reference it stay valid. See backend/docs/payment-archival.md.
 */

export const up = async (knex) => {
  await knex.schema.createTable("transaction_archives", (table) => {
    table
      .integer("transaction_id")
      .primary()
      .references("id")
      .inTable("transactions")
      .onDelete("CASCADE");
    table.jsonb("payload").notNullable();
    table.timestamp("archived_at").notNullable().defaultTo(knex.fn.now());
  });

  await knex.schema.alterTable("transactions", (table) => {
    table.timestamp("archived_at").nullable();
  });

  // Keeps the archival scan proportional to the rows still waiting for it.
  await knex.raw(`
    CREATE INDEX idx_transactions_unarchived
    ON transactions (created_at, id)
    WHERE archived_at IS NULL
  `);
};

export const down = async (knex) => {
  // Put archived fields back before dropping the only copy of them. A value
  // written after archival is newer than the archived one, so it wins.
  await knex.raw(`
    UPDATE transactions AS t
    SET extra = COALESCE(t.extra, a.payload->>'extra'),
        metadata = COALESCE(t.metadata, NULLIF(a.payload->'metadata', 'null'::jsonb))
    FROM transaction_archives AS a
    WHERE a.transaction_id = t.id
  `);

  await knex.raw("DROP INDEX IF EXISTS idx_transactions_unarchived");
  await knex.schema.alterTable("transactions", (table) => {
    table.dropColumn("archived_at");
  });
  await knex.schema.dropTableIfExists("transaction_archives");
};
