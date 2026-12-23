export const up = async (knex) => {
  const hasUserThreshold = await knex.schema.hasColumn("users", "two_factor_high_value_threshold_usd");
  if (!hasUserThreshold) {
    await knex.schema.alterTable("users", (table) => {
      table.decimal("two_factor_high_value_threshold_usd", 18, 2).nullable();
    });
  }

  const hasSettings = await knex.schema.hasTable("system_settings");
  if (!hasSettings) {
    await knex.schema.createTable("system_settings", (table) => {
      table.string("key", 100).primary();
      table.string("value", 255).notNullable();
      table.integer("updated_by").unsigned().nullable();
      table.timestamp("updated_at").defaultTo(knex.fn.now());
    });
  }
};

export const down = async (knex) => {
  await knex.schema.dropTableIfExists("system_settings");

  const hasUserThreshold = await knex.schema.hasColumn("users", "two_factor_high_value_threshold_usd");
  if (hasUserThreshold) {
    await knex.schema.alterTable("users", (table) => {
      table.dropColumn("two_factor_high_value_threshold_usd");
    });
  }
};
