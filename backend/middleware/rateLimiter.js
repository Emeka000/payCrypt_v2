import * as Sentry from "@sentry/node";
import RateLimitService from "../services/RateLimitService.js";
import AuditLog from "../models/AuditLog.js";
import User from "../models/User.js";
import logger from "../utils/logger.js";
import { findWhitelistSource } from "../services/IpWhitelistService.js";

/**
 * Rate Limiter Middleware Factory
 * @param {Object} options
 * @param {string} options.endpointName - Name for namespacing (e.g., 'login', 'transaction')
 * @param {number} options.windowMs - Refill window in ms (e.g., 60 * 60 * 1000 for hour)
 * @param {number} options.max - Capacity (max tokens)
 * @param {string} options.keyPrefix - Prefix for Redis keys
 */
export const rateLimit = (options = {}) => {
  const {
    endpointName = "api",
    windowMs = 60 * 60 * 1000,
    max = 1000,
    keyPrefix = "ratelimit"
  } = options;

  return async (req, res, next) => {
    // 1. IP Whitelist bypass (env baseline or runtime-managed) — always audited
    const whitelistSource = await findWhitelistSource(req.ip);
    if (whitelistSource) {
      logger.info(`[RateLimiter] Whitelisted IP bypassed rate limit`, {
        ip: req.ip,
        endpointName,
        source: whitelistSource,
        endpoint: req.originalUrl,
      });
      try {
        await AuditLog.create({
          userId: req.user?.id || null,
          action: "rate_limit_whitelist_bypass",
          resource: endpointName,
          endpoint: req.originalUrl,
          method: req.method,
          ipAddress: req.ip,
          details: { source: whitelistSource },
        });
      } catch (err) {
        logger.error("[RateLimiter] Failed to write whitelist bypass audit log", { ip: req.ip, error: err.message });
      }
      return next();
    }

    // 2. Identify user or IP
    const identifier = req.user?.id ? `user:${req.user.id}` : `ip:${req.ip}`;
    const redisKey = `${keyPrefix}:${endpointName}:${identifier}`;

    // 3. Determine limits based on tier
    let capacity = max;
    let refillRatePerMs = max / windowMs;

    if (req.user?.id) {
      try {
        const user = await User.findById(req.user.id);
        const tierLimits = RateLimitService.getTierLimits(user?.tier || "FREE", endpointName);
        capacity = tierLimits.capacity;
        refillRatePerMs = tierLimits.refillRatePerMs;
      } catch (err) {
        console.error("[RateLimiter] Failed to fetch user tier, using defaults:", err);
      }
    }

    // 4. Consume token
    const { allowed, remaining, error } = await RateLimitService.consume(
      redisKey,
      capacity,
      refillRatePerMs
    );

    // Redis is unreachable — fail open so an outage doesn't take down the API.
    // Rely on the warning log (and any downstream Sentry alerting) to surface it.
    if (error) {
      logger.warn(`[RateLimiter] Redis unavailable, allowing request for ${redisKey}`, { endpointName, error });
      return next();
    }

    // 5. Set Headers
    res.setHeader("X-RateLimit-Limit", String(Math.floor(capacity)));
    res.setHeader("X-RateLimit-Remaining", remaining);

    // Calculate reset time (when bucket will be full)
    const resetTime = Math.ceil(Date.now() / 1000 + (capacity - remaining) / (refillRatePerMs * 1000));
    res.setHeader("X-RateLimit-Reset", resetTime);

    if (!allowed) {
      // 6. Log Violation
      await AuditLog.create({
        userId: req.user?.id || null,
        action: "rate_limit_exceeded",
        resource: endpointName,
        endpoint: req.originalUrl,
        ipAddress: req.ip,
        details: { remaining, capacity, limitType: endpointName },
        statusCode: 429
      });

      Sentry.captureMessage(`Rate limit exceeded for ${endpointName}`, {
        level: "warning",
        tags: { endpointName, ip: req.ip },
        extra: { endpoint: req.originalUrl, identifier, capacity },
      });

      const retryAfter = Math.ceil(1 / (refillRatePerMs * 1000)); // Time to get 1 token
      res.setHeader("Retry-After", retryAfter);
      return res.status(429).json({
        error: "Too many requests",
        message: `Rate limit for ${endpointName} exceeded. Please try again later.`,
        retryAfter
      });
    }

    next();
  };
};

export const AUTH_RATE_LIMITS = {
  login: { endpointName: "login", windowMs: 15 * 60 * 1000, max: 5 },
  register: { endpointName: "register", windowMs: 60 * 60 * 1000, max: 5 },
  forgotPassword: { endpointName: "forgot-password", windowMs: 60 * 60 * 1000, max: 3 },
  resetPassword: { endpointName: "reset-password", windowMs: 60 * 60 * 1000, max: 3 },
  twoFactorVerify: { endpointName: "2fa-verify", windowMs: 15 * 60 * 1000, max: 5 },
};

export const strictAuthRateLimit = (preset) => {
  const config = AUTH_RATE_LIMITS[preset];
  if (!config) {
    throw new Error(`Unknown strictAuthRateLimit preset: ${preset}`);
  }
  return rateLimit(config);
};

export default rateLimit;
