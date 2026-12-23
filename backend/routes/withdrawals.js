import express from "express";
import * as withdrawalController from "../controllers/withdrawalController.js";
import { handlePaystackWebhook } from "../controllers/webhooks/paystackWebhook.js";
import { handleMonnifyWebhook } from "../controllers/webhooks/monnifyWebhook.js";

const router = express.Router();

/**
 * @swagger
 * tags:
 *   name: Withdrawals
 *   description: Bank withdrawal initiation and webhook callbacks
 */

/**
 * @swagger
 * /api/withdrawals/initiate:
 *   post:
 *     summary: Initiate a bank withdrawal
 *     description: Start a fiat withdrawal from crypto balance to a linked Nigerian bank account. Creates a withdrawal request that will be processed via Paystack or Monnify.
 *     tags: [Withdrawals]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - tokenId
 *               - bankAccountId
 *               - amountCrypto
 *             properties:
 *               tokenId:
 *                 type: integer
 *                 example: 1
 *                 description: ID of the token to sell
 *               bankAccountId:
 *                 type: integer
 *                 example: 1
 *                 description: ID of the linked bank account to receive funds
 *               amountCrypto:
 *                 type: number
 *                 example: 10.5
 *                 description: Amount of the token to withdraw (positive)
 *     responses:
 *       201:
 *         description: Withdrawal initiated (status is pending; transfer is processed asynchronously)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   example: "success"
 *                 message:
 *                   type: string
 *                   example: "Withdrawal initiated successfully"
 *                 data:
 *                   type: object
 *                   properties:
 *                     id:
 *                       type: integer
 *                     status:
 *                       type: string
 *                       example: "pending"
 *                     amount_crypto:
 *                       type: number
 *                     amount_fiat:
 *                       type: number
 *                     fee:
 *                       type: number
 *       400:
 *         description: Validation error, invalid bank account or token, insufficient balance, or amount too small to cover fees
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   example: "error"
 *                 message:
 *                   type: string
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Unexpected server error (message is generic; see logs)
 */
router.post("/initiate", withdrawalController.initiateWithdrawal);

/**
 * @swagger
 * /api/withdrawals/my:
 *   get:
 *     summary: Get user's withdrawal history
 *     description: List all withdrawal requests for the authenticated user.
 *     tags: [Withdrawals]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Withdrawal history
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   example: "success"
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id:
 *                         type: integer
 *                       reference:
 *                         type: string
 *                       amount:
 *                         type: number
 *                       status:
 *                         type: string
 *                         enum: [pending, processing, completed, failed]
 *                       created_at:
 *                         type: string
 *                         format: date-time
 *       401:
 *         description: Unauthorized
 */
router.get("/my", withdrawalController.getMyWithdrawals);

/**
 * @swagger
 * /api/withdrawals/{id}:
 *   get:
 *     summary: Get withdrawal details by ID
 *     tags: [Withdrawals]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Withdrawal ID
 *     responses:
 *       200:
 *         description: Withdrawal details
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   example: "success"
 *                 data:
 *                   type: object
 *                   properties:
 *                     id:
 *                       type: integer
 *                     reference:
 *                       type: string
 *                     amount:
 *                       type: number
 *                     fee:
 *                       type: number
 *                     status:
 *                       type: string
 *                     provider:
 *                       type: string
 *                       example: "paystack"
 *                     bank_details:
 *                       type: object
 *                     created_at:
 *                       type: string
 *       404:
 *         description: Withdrawal not found
 *       401:
 *         description: Unauthorized
 */
router.get("/:id", withdrawalController.getWithdrawalDetails);

/**
 * @swagger
 * /api/withdrawals/webhooks/paystack:
 *   post:
 *     summary: Paystack withdrawal webhook callback
 *     description: Webhook endpoint for Paystack to notify the platform about withdrawal status changes. This endpoint is public (no auth required) and validates the Paystack signature.
 *     tags: [Withdrawals]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             description: Paystack webhook event payload
 *             properties:
 *               event:
 *                 type: string
 *                 example: "transfer.success"
 *               data:
 *                 type: object
 *                 properties:
 *                   reference:
 *                     type: string
 *                   amount:
 *                     type: number
 *                   status:
 *                     type: string
 *     responses:
 *       200:
 *         description: Webhook processed
 */
router.post("/webhooks/paystack", handlePaystackWebhook);

/**
 * @swagger
 * /api/withdrawals/webhooks/monnify:
 *   post:
 *     summary: Monnify withdrawal webhook callback
 *     description: Webhook endpoint for Monnify to notify the platform about withdrawal status changes. This endpoint is public (no auth required) and validates the Monnify signature.
 *     tags: [Withdrawals]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             description: Monnify webhook event payload
 *     responses:
 *       200:
 *         description: Webhook processed
 */
router.post("/webhooks/monnify", handleMonnifyWebhook);

export default router;
