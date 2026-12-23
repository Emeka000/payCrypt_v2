import { isIP } from "net";
import redis from "../config/redis.js";
import logger from "../utils/logger.js";

/**
 * Runtime-managed IP whitelist entries live in a Redis set so every instance
 * sees the same list. Entries from the IP_WHITELIST env var are the static
 * baseline and can only be changed by redeploying.
 */
export const IP_WHITELIST_RUNTIME_KEY = "ratelimit:ip-whitelist:runtime";

const parseEnvWhitelist = () =>
  (process.env.IP_WHITELIST || "")
    .split(",")
    .map((ip) => ip.trim())
    .filter(Boolean);

/**
 * Returns "env" or "runtime" if the IP is whitelisted, otherwise null.
 * A Redis failure denies runtime bypass (fail closed) so an outage can never
 * widen the set of IPs that skip rate limiting.
 */
export const findWhitelistSource = async (ip) => {
  if (!ip) return null;
  if (parseEnvWhitelist().includes(ip)) return "env";

  try {
    const isMember = await redis.sIsMember(IP_WHITELIST_RUNTIME_KEY, ip);
    return isMember ? "runtime" : null;
  } catch (error) {
    logger.warn("[IpWhitelist] Runtime whitelist lookup failed, bypass denied", {
      ip,
      error: error.message,
    });
    return null;
  }
};

export const listWhitelistEntries = async () => ({
  env: parseEnvWhitelist(),
  runtime: (await redis.sMembers(IP_WHITELIST_RUNTIME_KEY)) || [],
});

export const isValidWhitelistIp = (ip) => typeof ip === "string" && isIP(ip) !== 0;

/**
 * @returns {Promise<{ ok: true } | { ok: false, reason: "env_managed" }>}
 */
export const addRuntimeWhitelistEntry = async (ip) => {
  if (parseEnvWhitelist().includes(ip)) {
    return { ok: false, reason: "env_managed" };
  }
  await redis.sAdd(IP_WHITELIST_RUNTIME_KEY, ip);
  return { ok: true };
};

/**
 * @returns {Promise<{ ok: true } | { ok: false, reason: "env_managed" | "not_found" }>}
 */
export const removeRuntimeWhitelistEntry = async (ip) => {
  if (parseEnvWhitelist().includes(ip)) {
    return { ok: false, reason: "env_managed" };
  }
  const removed = await redis.sRem(IP_WHITELIST_RUNTIME_KEY, ip);
  return removed > 0 ? { ok: true } : { ok: false, reason: "not_found" };
};
