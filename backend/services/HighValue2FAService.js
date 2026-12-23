import db from "../config/database.js";

/**
 * High-value 2FA threshold.
 *
 * - System threshold (admin-configurable, stored in `system_settings`) is the
 *   USD value above which 2FA is required. It falls back to the
 *   HIGH_VALUE_2FA_THRESHOLD_USD env var, then to 100.
 * - Per-user threshold (`users.two_factor_high_value_threshold_usd`) can only
 *   tighten the system value. The effective threshold is therefore
 *   min(userThreshold, systemThreshold), and it is the system value when the
 *   user has not set one.
 */

export const SYSTEM_THRESHOLD_KEY = "high_value_2fa_threshold_usd";

const parseThreshold = (raw) => {
  const value = Number(raw);
  return raw !== null && raw !== undefined && raw !== "" && Number.isFinite(value) && value >= 0 ? value : null;
};

const DEFAULT_SYSTEM_THRESHOLD_USD = parseThreshold(process.env.HIGH_VALUE_2FA_THRESHOLD_USD) ?? 100;

export const getSystemHighValueThresholdUsd = async () => {
  const row = await db("system_settings").where({ key: SYSTEM_THRESHOLD_KEY }).first();
  return parseThreshold(row?.value) ?? DEFAULT_SYSTEM_THRESHOLD_USD;
};

export const setSystemHighValueThresholdUsd = async (thresholdUsd, updatedBy) => {
  await db("system_settings")
    .insert({
      key: SYSTEM_THRESHOLD_KEY,
      value: String(thresholdUsd),
      updated_by: updatedBy,
      updated_at: db.fn.now(),
    })
    .onConflict("key")
    .merge();
};

export const getEffectiveHighValueThresholdUsd = async (user) => {
  const systemThresholdUsd = await getSystemHighValueThresholdUsd();
  const userThresholdUsd = parseThreshold(user?.two_factor_high_value_threshold_usd);

  if (userThresholdUsd === null) return systemThresholdUsd;
  return Math.min(userThresholdUsd, systemThresholdUsd);
};
