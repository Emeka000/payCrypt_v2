import express from "express";
import {
  getIndexerStatus,
  resetIndexerBlock,
  getIndexerDeadLetters,
  replayIndexerDeadLetterEvent,
} from "../controllers/indexerAdminController.js";
import { authenticate, requireAdmin } from "../middleware/auth.js";
import { requirePermission, PERMISSIONS } from "../middleware/permissions.js";

const router = express.Router();

/**
 * @swagger
 * tags:
 *   name: Admin - Indexer
 *   description: Smart contract event indexer administration
 */

/**
 * @swagger
 * /api/admin/indexer/status:
 *   get:
 *     summary: Get smart contract indexer status
 *     description: Returns the last indexed block per chain and current indexing status
 *     tags: [Admin - Indexer]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Indexer status
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: object
 *                   properties:
 *                     base:
 *                       type: object
 *                       properties:
 *                         lastIndexedBlock:
 *                           type: integer
 *                         status:
 *                           type: string
 *                           enum: [active, pending]
 *       401:
 *         description: Unauthorized
 */
router.get("/status", authenticate, requireAdmin, getIndexerStatus);

/**
 * @swagger
 * /api/admin/indexer/reset/{chain}:
 *   post:
 *     summary: Reset indexer for a specific chain
 *     description: Resets the last indexed block, causing a full re-index from the beginning
 *     tags: [Admin - Indexer]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: chain
 *         required: true
 *         schema:
 *           type: string
 *           enum: [base, lisk, flow, u2u]
 *     responses:
 *       200:
 *         description: Indexer reset successfully
 *       400:
 *         description: Invalid chain
 */
router.post("/reset/:chain", authenticate, requirePermission(PERMISSIONS.INDEXER_RESET), resetIndexerBlock);

/**
 * @swagger
 * /api/admin/indexer/dlq:
 *   get:
 *     summary: List indexer dead-letter events
 *     description: Returns contract indexer events that failed all retries, oldest first
 *     tags: [Admin - Indexer]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: chain
 *         schema:
 *           type: string
 *           enum: [base, lisk, flow, u2u]
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 50
 *           maximum: 100
 *       - in: query
 *         name: offset
 *         schema:
 *           type: integer
 *           default: 0
 *     responses:
 *       200:
 *         description: Dead-letter events
 *       400:
 *         description: Invalid chain
 *       401:
 *         description: Unauthorized
 */
router.get("/dlq", authenticate, requireAdmin, getIndexerDeadLetters);

/**
 * @swagger
 * /api/admin/indexer/dlq/{id}/replay:
 *   post:
 *     summary: Replay a single indexer dead-letter event
 *     description: Re-processes the event; the dead-letter row is removed only on success
 *     tags: [Admin - Indexer]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Event replayed and removed from the dead-letter table
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Dead letter not found
 *       422:
 *         description: Replay failed; the dead-letter row was kept
 */
router.post("/dlq/:id/replay", authenticate, requireAdmin, replayIndexerDeadLetterEvent);

export default router;
