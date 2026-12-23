/**
 * Dead-letter table for contract indexer events that failed processing after
 * all in-line retries. Rows keep the raw log so they can be replayed later.
 *
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
export async function up(knex) {
  return knex.schema.createTable("indexer_dead_letters", (table) => {
    table.increments("id").primary();
    table.string("event_id", 255).notNullable().unique();
    table.string("chain", 32).notNullable();
    table.string("tx_hash", 128).notNullable();
    table.integer("log_index").unsigned().notNullable();
    table.bigInteger("block_number").unsigned().nullable();
    table.jsonb("log").notNullable();
    table.text("error").nullable();
    table.integer("attempts").unsigned().notNullable().defaultTo(0);
    table.timestamp("created_at").defaultTo(knex.fn.now());
    table.timestamp("updated_at").defaultTo(knex.fn.now());
    table.index(["chain", "id"]);
  });
}

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
export async function down(knex) {
  return knex.schema.dropTableIfExists("indexer_dead_letters");
}
