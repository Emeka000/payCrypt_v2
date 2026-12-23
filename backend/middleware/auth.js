import db from "../config/database.js";
import { createUserRateLimiter, createTierRateLimiter } from "../config/rateLimiting.js";
import * as Sentry from "@sentry/node";
import { verifyToken } from "../config/jwt.js";
import { ACCESS_COOKIE } from "../utils/authCookies.js";

const ADMIN_ROLES = ["admin", "super_admin"];

export const requireAdmin = (req, res, next) => {
  if (!ADMIN_ROLES.includes(req.user?.role)) {
    return res.status(403).json({ error: 'Admin access required' });
  }
  next();
};

export const isAdmin = requireAdmin;

/** Restricts a route to super_admin only (for elevated operations). */
export const requireSuperAdmin = (req, res, next) => {
  if (req.user?.role !== 'super_admin') {
    return res.status(403).json({ error: 'Super admin access required' });
  }
  next();
};

const ISO_UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/**
 * Whether legacy bearer tokens are still accepted. Fails closed: the cutoff must
 * be a strict ISO 8601 UTC timestamp. Date.parse alone is not enough, because it
 * guesses at malformed input ("disabled 2099" parses as the year 2099).
 */
const isLegacyBearerAllowed = () => {
  if (process.env.LEGACY_BEARER_AUTH_ENABLED !== "true") return false;
  const until = process.env.LEGACY_BEARER_AUTH_UNTIL ?? "";
  // An impossible date such as month 13 gives NaN, and this comparison is false.
  return ISO_UTC_TIMESTAMP.test(until) && Date.now() < Date.parse(until);
};

export const authenticate = async (req, res, next) => {
  try {
    const bearerToken = req.headers.authorization?.split(" ")[1];
    const token = bearerToken || req.cookies?.[ACCESS_COOKIE];

    if (!token) {
      return res.status(401).json({ error: "Access token required" });
    }
    const decoded = verifyToken(token);
    if (!bearerToken && decoded.sessionId) {
      const session = await db("auth_sessions").where({ id: decoded.sessionId, user_id: decoded.userId }).whereNull("revoked_at").where("expires_at", ">", new Date()).first();
      if (!session) return res.status(401).json({ error: "Session expired" });
    }
    if (bearerToken && !isLegacyBearerAllowed()) {
      return res.status(401).json({ error: "Bearer authentication is disabled" });
    }
    const user = await db("users").where({ id: decoded.userId }).first();
    if (!user) {
      return res.status(401).json({ error: "Invalid token" });
    }
    req.user = user;
    // Id only: email/username are PII and must not leave the process via Sentry.
    Sentry.setUser({ id: user.id });
    next();
  } catch (error) {
    res.status(401).json({ error: "Invalid token" });
  }
};

export const authenticateJwtOrApiKey = async (req, res, next) => {
  const token = req.headers.authorization?.split(" ")[1];
  const apiKey = req.headers["x-api-key"];
  if (apiKey) {
    return authenticateApiKey(req, res, next);
  }
  if (token) {
    return authenticate(req, res, next);
  }
  return res.status(401).json({ error: "Access token or API key required" });
};

/**
 * Per-user tier-based rate limiter - use after authenticate for protected routes
 * Uses Redis sliding window; keys by user ID
 * Respects user tier: FREE=100 req/min, PREMIUM=1000 req/min
 */
export const userRateLimiter = createTierRateLimiter({
  type: "user",
  message: "Too many requests from this user, please try again later",
});

/**
 * Authenticate + per-user rate limiting (convenience for protected routes)
 */
export const authenticateWithRateLimit = [authenticate, userRateLimiter];