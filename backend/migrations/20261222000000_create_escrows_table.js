// Off-chain record of Soroban escrows, including dispute, resolution and
// arbiter fields. Statuses are listed in models/Escrow.js.
export const up = async (knex) => {
  if (await knex.schema.hasTable("escrows")) return;

  await knex.schema.createTable("escrows", (table) => {
    table.increments("id").primary();
    table.integer("depositor_id").unsigned().notNullable()
      .references("id").inTable("users").onDelete("RESTRICT");
    table.integer("beneficiary_id").unsigned().notNullable()
      .references("id").inTable("users").onDelete("RESTRICT");
    table.integer("arbiter_id").unsigned().nullable()
      .references("id").inTable("users").onDelete("SET NULL");
    table.string("sender_tag", 255).nullable();
    table.string("recipient_tag", 255).notNullable();
    table.decimal("amount", 36, 18).notNullable();
    table.string("token", 64).notNullable();
    // Each contract instance holds exactly one escrow.
    table.string("contract_address", 56).nullable().unique();
    table.string("status", 20).notNullable().defaultTo("pending");
    table.timestamp("expires_at").notNullable();

    table.integer("disputed_by").unsigned().nullable()
      .references("id").inTable("users").onDelete("SET NULL");
    table.text("dispute_reason").nullable();
    table.timestamp("disputed_at").nullable();

    table.string("resolution", 20).nullable(); // released | refunded
    table.text("resolution_note").nullable();
    table.integer("resolved_by").unsigned().nullable()
      .references("id").inTable("users").onDelete("SET NULL");
    table.timestamp("resolved_at").nullable();

    table.string("refund_tx_hash", 64).nullable();
    table.timestamp("refund_attempted_at").nullable();

    table.timestamp("created_at").defaultTo(knex.fn.now());
    table.timestamp("updated_at").defaultTo(knex.fn.now());

    table.index("depositor_id");
    table.index("beneficiary_id");
    table.index("arbiter_id");
    table.index(["status", "expires_at"]);
  });
};

export const down = async (knex) => {
  await knex.schema.dropTableIfExists("escrows");
};
