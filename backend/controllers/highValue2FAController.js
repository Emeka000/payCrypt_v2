import User from "../models/User.js";
import Balance from "../models/Balance.js";
import Token from "../models/Token.js";
import { verifyUserTwoFactorToken } from "./authController.js";
import {
  getEffectiveHighValueThresholdUsd,
  getSystemHighValueThresholdUsd,
  setSystemHighValueThresholdUsd,
} from "../services/HighValue2FAService.js";

/**
 * Requires a valid 2FA token when a transfer's USD value is above the user's
 * effective high-value threshold. Users without 2FA enabled are not affected.
 *
 * Expects `balance_id` and `amount` in the request body, the same fields the
 * transfer controllers use. If the balance or token cannot be resolved, the
 * middleware passes the request through and the controller rejects it.
 */
export const requireHighValue2FA = async (req, res, next) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    if (!user.two_factor_enabled) {
      return next();
    }

    const balanceId = req.body?.balance_id;
    if (!balanceId) {
      return next();
    }

    const balance = await Balance.findById(balanceId);
    if (!balance || balance.user_id !== user.id) {
      return next();
    }

    const token = await Token.findById(balance.token_id);
    const amount = Number(req.body?.amount);
    // Fail closed: an unpriced token cannot be shown to be under the threshold.
    const usdValue = token?.price == null ? Infinity : amount * Number(token.price);

    const thresholdUsd = await getEffectiveHighValueThresholdUsd(user);
    if (!(usdValue > thresholdUsd)) {
      return next();
    }

    if (!String(req.body?.twoFactorToken || "").trim()) {
      return res.status(403).json({
        error: "2FA token required for transfers above your high-value threshold",
        code: "TWO_FACTOR_REQUIRED",
      });
    }

    if (!(await verifyUserTwoFactorToken(user, req.body.twoFactorToken))) {
      return res.status(403).json({ error: "Invalid 2FA token", code: "INVALID_TWO_FACTOR_TOKEN" });
    }

    next();
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/** PUT /api/auth/2fa/high-value-threshold — user sets their own threshold (USD, or null to clear). */
export const setUserHighValueThreshold = async (req, res) => {
  try {
    const { thresholdUsd } = req.body;

    const user = await User.setHighValueThreshold(req.user.id, thresholdUsd);
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    res.json({
      userThresholdUsd: thresholdUsd,
      effectiveThresholdUsd: await getEffectiveHighValueThresholdUsd(user),
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/** PUT /api/admin/security/high-value-2fa-threshold — admin sets the system-wide threshold (USD). */
export const setSystemHighValueThreshold = async (req, res) => {
  try {
    const { thresholdUsd } = req.body;

    await setSystemHighValueThresholdUsd(thresholdUsd, req.user.id);

    res.json({ systemThresholdUsd: await getSystemHighValueThresholdUsd() });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};
