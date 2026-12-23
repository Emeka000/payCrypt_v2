import express from "express";
import { setSystemHighValueThreshold } from "../controllers/highValue2FAController.js";
import { authenticate, requireAdmin } from "../middleware/auth.js";
import { validate } from "../middleware/validation.js";
import { auditLog } from "../middleware/audit.js";
import { systemHighValueThresholdSchema } from "../schemas/auth.js";

const router = express.Router();

// Security configuration is admin-only.
router.use(authenticate);
router.use(requireAdmin);

/**
 * @swagger
 * tags:
 *   name: Admin Security
 *   description: System-wide security configuration (admin only)
 */

/**
 * @swagger
 * /api/admin/security/high-value-2fa-threshold:
 *   put:
 *     summary: Set the system-wide high-value 2FA threshold
 *     description: Transfers above this USD value require 2FA for every user with 2FA enabled. Users can lower their own threshold but cannot exceed this value.
 *     tags: [Admin Security]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [thresholdUsd]
 *             properties:
 *               thresholdUsd:
 *                 type: number
 *                 minimum: 0
 *                 example: 100
 *     responses:
 *       200:
 *         description: System threshold updated
 *       400:
 *         description: Validation error
 *       403:
 *         description: Admin access required
 */
router.put(
  "/high-value-2fa-threshold",
  validate(systemHighValueThresholdSchema),
  auditLog("auth"),
  setSystemHighValueThreshold
);

export default router;
