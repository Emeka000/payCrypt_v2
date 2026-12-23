import * as StellarSdk from "@stellar/stellar-sdk";
import db from "../config/database.js";
import BatchPayment from "../models/BatchPayment.js";
import PaymentService from "./PaymentService.js";
import Token from "../models/Token.js";
import Transaction from "../models/Transaction.js";
import pLimit from "p-limit";
import batchPaymentQueue from "../queues/batchPaymentQueue.js";
import KeyVaultService from "./KeyVaultService.js";
import { buildMerkleTree, getProof, verifyLeaf } from "../utils/merkle.js";

const { TransactionBuilder, Operation, Asset, Keypair, Memo } = StellarSdk;

const STELLAR_ADDRESS_REGEX = /^G[A-Z0-9]{55}$/;
const STELLAR_CHAIN_ID = 6;
const STELLAR_BASE_FEE = 100;

// Batches larger than this are handed off to the background queue instead of
// being processed inline on the request (issue #506: "small batches process
// immediately; large batches queue once").
const BATCH_QUEUE_THRESHOLD =
  Math.max(1, parseInt(process.env.BATCH_QUEUE_THRESHOLD, 10) || 20);

// Bounded concurrency for non-atomic batch items: a p-limit semaphore caps how
// many payments run at once so a large batch can't fan out unboundedly against
// the payment provider (issue #506: "parallel execution never exceeds the
// configured concurrency"). Configurable via env for load tuning/tests.
const BATCH_PAYMENT_CONCURRENCY =
  Math.max(1, parseInt(process.env.BATCH_PAYMENT_CONCURRENCY, 10) || 10);

const BATCH_STATUS = {
  PENDING: "pending",
  PROCESSING: "processing",
  COMPLETED: "completed",
  PARTIAL_FAILED: "partial_failed",
  FAILED: "failed",
};

// Stable, provider-agnostic outcome shape layered on top of the existing
// `success`/`httpStatus`/`data` response (issue #506). Kept additive so
// existing callers/tests that only read `success`/`httpStatus`/`data` are
// unaffected, while new/updated callers get a normalized
// `status`/`results`/`succeededCount`/`failedCount` contract for full
// success, partial failure, and total failure alike.
const RESULT_STATUS = {
  SUCCESS: "success",
  PARTIAL: "partial",
  FAILED: "failed",
};

function toResultStatus(batchStatus) {
  switch (batchStatus) {
    case BATCH_STATUS.COMPLETED:
      return RESULT_STATUS.SUCCESS;
    case BATCH_STATUS.PARTIAL_FAILED:
      return RESULT_STATUS.PARTIAL;
    default:
      return RESULT_STATUS.FAILED;
  }
}

class BatchProcessingError extends Error {
  constructor(message, { results = [], statusCode = 400 } = {}) {
    super(message);
    this.name = "BatchProcessingError";
    this.results = results;
    this.statusCode = statusCode;
  }
}

class BatchPaymentService {
  /**
   * Upper bound on concurrently in-flight payments within a non-atomic
   * batch (issue #506: "parallel execution never exceeds the configured
   * concurrency"). Configurable via env for load tuning; overridable
   * directly (`BatchPaymentService.PARALLEL_CONCURRENCY = n`) in tests that
   * need to assert the bound is actually respected.
   */
  static PARALLEL_CONCURRENCY = Math.max(
    1,
    parseInt(process.env.BATCH_PAYMENT_CONCURRENCY, 10) || 10,
  );

  async createBatchPayment({
    userId,
    senderTag,
    payments,
    atomic = true,
    asset = "XLM",
    assetIssuer = null,
    memo = null,
  }) {
    const normalizedAsset = asset || "XLM";
    const normalizedAssetIssuer = normalizedAsset === "XLM" ? null : assetIssuer;
    const totalAmount = payments.reduce(
      (sum, payment) => PaymentService.formatStroops(
        PaymentService.parseAmountToStroops(sum) + PaymentService.parseAmountToStroops(payment.amount || '0'),
      ),
      '0',
    );
    const BATCH_QUEUE_THRESHOLD = 20;

    if (payments.length > BATCH_QUEUE_THRESHOLD) {
      const batch = await BatchPayment.create({
        user_id: userId,
        reference: this.createBatchReference(),
        sender_tag: senderTag,
        asset: normalizedAsset,
        asset_issuer: normalizedAssetIssuer,
        memo: memo || null,
        atomic,
        status: BATCH_STATUS.PENDING,
        total_items: payments.length,
        processed_items: 0,
        successful_items: 0,
        failed_items: 0,
        total_amount: totalAmount,
        results: [],
      });

      await batchPaymentQueue.add("process-batch", {
        userId,
        senderTag,
        payments,
        atomic,
        asset: normalizedAsset,
        assetIssuer: normalizedAssetIssuer,
        memo,
        batchId: batch.id,
      });

      return {
        success: true,
        httpStatus: 202,
        message: "Batch payment queued for background processing",
        data: {
          batchId: batch.id,
          reference: batch.reference,
          status: batch.status,
          total_items: batch.total_items
        },
      };
    }

    const batch = await BatchPayment.create({
      user_id: userId,
      reference: this.createBatchReference(),
      sender_tag: senderTag,
      asset: normalizedAsset,
      asset_issuer: normalizedAssetIssuer,
      memo: memo || null,
      atomic,
      status: BATCH_STATUS.PENDING,
      total_items: payments.length,
      processed_items: 0,
      successful_items: 0,
      failed_items: 0,
      total_amount: totalAmount,
      results: [],
    });

    try {
      const token = await Token.findBySymbol(normalizedAsset);
      if (!token) {
        throw new BatchProcessingError(`Token ${normalizedAsset} not found in database`);
      }

      const preparedBatch = await this.prepareBatch({
        senderTag,
        payments,
        asset: normalizedAsset,
        assetIssuer: normalizedAssetIssuer,
        token,
      });

      if (atomic) {
        return await this.processAtomicBatch({
          batch,
          preparedBatch,
          userId,
          senderTag,
          asset: normalizedAsset,
          assetIssuer: normalizedAssetIssuer,
          memo,
        });
      }

      return await this.processNonAtomicBatch({
        batch,
        preparedBatch,
        userId,
        senderTag,
        asset: normalizedAsset,
        assetIssuer: normalizedAssetIssuer,
        memo,
      });
    } catch (error) {
      const results =
        error.results && error.results.length > 0
          ? error.results
          : payments.map((payment, index) => this.buildFailedResult(index, payment, error.message));
      const failedBatch = await this.failBatch(batch.id, error.message, results);

      return {
        success: false,
        httpStatus: this.getFailureStatusCode(error),
        message: error.message,
        data: failedBatch,
        // Stable outcome shape (issue #506): a batch that never got past
        // validation/preparation is a total failure — every item is failed.
        status: RESULT_STATUS.FAILED,
        results,
        succeededCount: 0,
        failedCount: results.length,
      };
    }
  }

  async getBatchStatus({ batchId, userId }) {
    return await BatchPayment.getDetailedByIdForUser(batchId, userId);
  }

  async prepareBatch({ senderTag, payments, asset, assetIssuer, token }) {
    const senderAddress = await PaymentService.resolveTag(senderTag);

    if (!STELLAR_ADDRESS_REGEX.test(senderAddress)) {
      throw new BatchProcessingError("Invalid sender Stellar address");
    }

    const validItems = [];
    const failures = [];

    for (const [index, payment] of payments.entries()) {
      try {
        const recipientAddress = await PaymentService.resolveTag(payment.recipientTag);
        if (!STELLAR_ADDRESS_REGEX.test(recipientAddress)) {
          throw new Error("Invalid recipient Stellar address");
        }

        if (recipientAddress === senderAddress) {
          throw new Error("Cannot send payment to yourself");
        }

        try {
          await PaymentService.server.loadAccount(recipientAddress);
        } catch (error) {
          throw new Error("Recipient account does not exist on Stellar network");
        }

        const amount = PaymentService.formatStroops(PaymentService.parseAmountToStroops(payment.amount));
        const feeInfo = PaymentService.calculateFee(amount, asset);
        const totalCost = PaymentService.formatStroops(
          PaymentService.parseAmountToStroops(amount) + BigInt(feeInfo.feeStroops),
        );

        validItems.push({
          index,
          recipientTag: payment.recipientTag,
          recipientAddress,
          amount,
          notes: payment.notes || null,
          feeInfo,
          usdValue: Number(amount) * (token.price || 0),
          totalCost,
        });
      } catch (error) {
        failures.push(this.buildFailedResult(index, payment, error.message));
      }
    }

    // Compute a Merkle root over the valid payment leaves (recipient + amount +
    // token) so the batch's integrity can be verified before each payment runs.
    let merkleRoot = null;
    if (validItems.length > 0) {
      const leaves = validItems.map((item) => ({
        recipient: item.recipientAddress,
        amount: item.amount,
        token: asset,
      }));
      const { tree } = buildMerkleTree(leaves);
      merkleRoot = tree.getHexRoot();
      // Attach each leaf + its Merkle proof so it can be re-verified against the
      // persisted root immediately before execution.
      validItems.forEach((item, i) => {
        item.leaf = leaves[i];
        item.merkleProof = getProof(tree, leaves[i]);
      });
    }

    return {
      senderAddress,
      validItems,
      failures,
      totalCost: validItems.reduce(
        (sum, item) => PaymentService.formatStroops(
          PaymentService.parseAmountToStroops(sum) + PaymentService.parseAmountToStroops(item.totalCost),
        ),
        '0',
      ),
      totalFees: validItems.reduce(
        (sum, item) => PaymentService.formatStroops(
          PaymentService.parseAmountToStroops(sum) + BigInt(item.feeInfo.feeStroops),
        ),
        '0',
      ),
      totalAmount: validItems.reduce(
        (sum, item) => PaymentService.formatStroops(
          PaymentService.parseAmountToStroops(sum) + PaymentService.parseAmountToStroops(item.amount),
        ),
        '0',
      ),
      token,
    };
  }

  /**
   * Verify a prepared batch item's Merkle proof against the batch root.
   * Throws a BatchProcessingError (integrity failure) if the leaf does not
   * belong to the committed root — this indicates the batch was tampered with
   * after the root was computed.
   */
  assertLeafIntegrity(item, merkleRoot) {
    if (!merkleRoot) return;
    const ok = verifyLeaf({
      root: merkleRoot,
      leaf: item.leaf,
      proof: item.merkleProof,
    });
    if (!ok) {
      throw new BatchProcessingError(
        `Batch integrity check failed for item ${item.index}: Merkle proof does not match committed root`,
        { statusCode: 409 },
      );
    }
  }

  async processAtomicBatch({
    batch,
    preparedBatch,
    userId,
    senderTag,
    asset,
    assetIssuer,
    memo,
  }) {
    const { senderAddress, validItems, failures, token, totalAmount, totalFees, totalCost, merkleRoot } = preparedBatch;

    if (failures.length > 0) {
      throw new BatchProcessingError("Batch validation failed", {
        results: this.buildAtomicFailureResults(batch.total_items, validItems, failures),
      });
    }

    if (validItems.length === 0) {
      throw new BatchProcessingError("Batch validation failed", {
        results: [],
      });
    }

    const balance = await PaymentService.getBalance(senderAddress, asset, assetIssuer);
    if (PaymentService.parseAmountToStroops(balance) < PaymentService.parseAmountToStroops(totalCost)) {
      throw new BatchProcessingError(
        `Insufficient funds. Balance: ${balance} ${asset}, required: ${totalCost} ${asset}`,
        {
          results: validItems.map((item) =>
            this.buildFailedResult(item.index, item, `Insufficient funds. Balance: ${balance} ${asset}, required: ${totalCost} ${asset}`)
          ),
        }
      );
    }

    await BatchPayment.update(batch.id, {
      status: BATCH_STATUS.PROCESSING,
      merkle_root: merkleRoot,
    });

    const trx = await db.transaction();

    try {
      const transactionIds = [];

      for (const item of validItems) {
        // Integrity gate: verify this leaf against the committed Merkle root
        // before creating the DB record or including it in the on-chain tx.
        this.assertLeafIntegrity(item, merkleRoot);

        const inserted = await trx("transactions").insert({
          user_id: userId,
          token_id: token.id,
          chain_id: STELLAR_CHAIN_ID,
          batch_id: batch.id,
          batch_item_index: item.index,
          reference: `${batch.reference}-${item.index + 1}`,
          type: "payment",
          status: "pending",
          amount: item.amount,
          usd_value: item.usdValue,
          from_address: senderAddress,
          to_address: item.recipientAddress,
          description: memo || `Batch payment from ${senderTag} to ${item.recipientTag}`,
          extra: JSON.stringify({
            fee: item.feeInfo.fee,
            baseFee: item.feeInfo.baseFee,
            networkFee: item.feeInfo.networkFee,
            asset,
            assetIssuer,
            senderTag,
            recipientTag: item.recipientTag,
            notes: item.notes,
            batchId: batch.id,
            batchReference: batch.reference,
            batchItemIndex: item.index,
            atomic: true,
          }),
        }).returning("id");

        transactionIds.push(Array.isArray(inserted) ? (inserted[0]?.id ?? inserted[0]) : inserted);
      }

      const signedXdr = await this.createAtomicBatchTransaction({
        senderAddress,
        validItems,
        asset,
        assetIssuer,
        memo,
        userId,
      });

      const submitResult = await PaymentService.submitTransaction(signedXdr);

      for (const transactionId of transactionIds) {
        await trx("transactions")
          .where({ id: transactionId })
          .update({
            status: "completed",
            tx_hash: submitResult.hash,
            timestamp: submitResult.createdAt || new Date().toISOString(),
            updated_at: db.fn.now(),
          });
      }

      await trx.commit();

      const transactions = await Promise.all(transactionIds.map((id) => Transaction.findById(id)));
      const results = validItems.map((item, index) => ({
        index: item.index,
        recipientTag: item.recipientTag,
        amount: item.amount,
        notes: item.notes,
        status: "completed",
        fee: item.feeInfo.fee,
        transactionId: transactions[index]?.id,
        txHash: submitResult.hash,
        reference: transactions[index]?.reference,
      }));

      const updatedBatch = await BatchPayment.update(batch.id, {
        status: BATCH_STATUS.COMPLETED,
        processed_items: validItems.length,
        successful_items: validItems.length,
        failed_items: 0,
        total_amount: totalAmount,
        tx_hash: submitResult.hash,
        ledger: String(submitResult.ledger ?? ""),
        failure_reason: null,
        results,
        completed_at: db.fn.now(),
      });

      return {
        success: true,
        httpStatus: 201,
        message: "Batch payment processed successfully",
        status: RESULT_STATUS.SUCCESS,
        results,
        succeededCount: validItems.length,
        failedCount: 0,
        data: {
          ...updatedBatch,
          merkleRoot,
          transactions,
          total_fees: totalFees,
        },
      };
    } catch (error) {
      await trx.rollback();
      throw new BatchProcessingError(error.message, {
        statusCode: this.getFailureStatusCode(error),
        results: validItems.map((item) => this.buildFailedResult(item.index, item, error.message)),
      });
    }
  }

  /**
   * Internal method called by worker to process a queued batch
   */
  async processQueuedBatch({
    batchId,
    userId,
    senderTag,
    payments,
    atomic,
    asset,
    assetIssuer,
    memo,
  }) {
    const batch = await BatchPayment.findById(batchId);
    if (!batch) throw new Error(`Batch ${batchId} not found`);

    try {
      const token = await Token.findBySymbol(asset);
      const preparedBatch = await this.prepareBatch({
        senderTag,
        payments,
        asset,
        assetIssuer,
        token,
      });

      if (atomic) {
        return await this.processAtomicBatch({
          batch,
          preparedBatch,
          userId,
          senderTag,
          asset,
          assetIssuer,
          memo,
        });
      }

      return await this.processNonAtomicBatch({
        batch,
        preparedBatch,
        userId,
        senderTag,
        asset,
        assetIssuer,
        memo,
      });
    } catch (error) {
      await this.failBatch(
        batch.id,
        error.message,
        error.results && error.results.length > 0
          ? error.results
          : payments.map((payment, index) => this.buildFailedResult(index, payment, error.message))
      );
      throw error;
    }
  }

  async processNonAtomicBatch({
    batch,
    preparedBatch,
    userId,
    senderTag,
    asset,
    assetIssuer,
    memo,
  }) {
    const { senderAddress, validItems, failures, merkleRoot } = preparedBatch;
    const results = Array(batch.total_items).fill(null);
    let successfulItems = 0;
    let failedItems = 0;
    let processedItems = 0;

    for (const failure of failures) {
      results[failure.index] = failure;
      failedItems += 1;
      processedItems += 1;
    }

    if (validItems.length === 0) {
      const failedBatch = await this.failBatch(batch.id, "Batch validation failed", results.filter(Boolean));

      return {
        success: false,
        httpStatus: 400,
        message: "Batch validation failed",
        data: failedBatch,
        status: RESULT_STATUS.FAILED,
        results: results.filter(Boolean),
        succeededCount: 0,
        failedCount: failedItems,
      };
    }

    let remainingBalance = await PaymentService.getBalance(senderAddress, asset, assetIssuer);

    await BatchPayment.update(batch.id, {
      status: BATCH_STATUS.PROCESSING,
      merkle_root: merkleRoot,
      processed_items: processedItems,
      successful_items: successfulItems,
      failed_items: failedItems,
      results: results.filter(Boolean),
    });

    const limit = pLimit(this.PARALLEL_CONCURRENCY ?? BatchPaymentService.PARALLEL_CONCURRENCY);
    const tasks = validItems.map((item) => {
      return limit(async () => {
        const remainingBalanceStroops = PaymentService.parseAmountToStroops(remainingBalance);
        if (remainingBalanceStroops < PaymentService.parseAmountToStroops(item.totalCost)) {
          results[item.index] = this.buildFailedResult(
            item.index,
            item,
            `Insufficient funds for batch item. Remaining balance: ${remainingBalance} ${asset}, required: ${item.totalCost} ${asset}`
          );
          failedItems += 1;
          processedItems += 1;
          return;
        }
        remainingBalance -= item.totalCost;

        try {
          const paymentResult = await PaymentService.processPayment({
            senderTag,
            recipientTag: item.recipientTag,
            amount: item.amount,
            asset,
            assetIssuer,
            memo,
            userId,
          });

          const transaction = await Transaction.findById(paymentResult.transactionId);
          const existingExtra = transaction?.extra ? this.parseExtra(transaction.extra) : {};

          await Transaction.update(paymentResult.transactionId, {
            batch_id: batch.id,
            batch_item_index: item.index,
            extra: JSON.stringify({
              ...existingExtra,
              notes: item.notes,
              batchId: batch.id,
              batchReference: batch.reference,
              batchItemIndex: item.index,
              atomic: false,
            }),
          });

          results[item.index] = {
            index: item.index,
            recipientTag: item.recipientTag,
            amount: item.amount,
            notes: item.notes,
            status: "completed",
            fee: paymentResult.fee,
            transactionId: paymentResult.transactionId,
            txHash: paymentResult.txHash,
          };

          remainingBalance = PaymentService.formatStroops(
            remainingBalanceStroops - PaymentService.parseAmountToStroops(item.totalCost),
          );
          successfulItems += 1;
        } catch (error) {
          // The reservation taken above was never spent — return it to the
          // pool so a later item in the batch can still use it.
          remainingBalance += item.totalCost;
          results[item.index] = this.buildFailedResult(item.index, item, error.message);
          failedItems += 1;
        }

        processedItems += 1;

        await BatchPayment.update(batch.id, {
          processed_items: processedItems,
          successful_items: successfulItems,
          failed_items: failedItems,
          results: results.filter(Boolean),
          failure_reason: failedItems > 0 ? "One or more batch items failed" : null,
        });
      });
    });

    await Promise.all(tasks);

    const finalStatus = this.getFinalStatus(successfulItems, failedItems);
    const updatedBatch = await BatchPayment.update(batch.id, {
      status: finalStatus,
      processed_items: processedItems,
      successful_items: successfulItems,
      failed_items: failedItems,
      results: results.filter(Boolean),
      failure_reason: failedItems > 0 ? "One or more batch items failed" : null,
      completed_at: db.fn.now(),
    });

    // Send summary notification
    await this.sendSummaryNotification(updatedBatch);

    return {
      success: finalStatus === BATCH_STATUS.COMPLETED,
      httpStatus: finalStatus === BATCH_STATUS.PARTIAL_FAILED ? 207 : finalStatus === BATCH_STATUS.COMPLETED ? 201 : 400,
      message: finalStatus === BATCH_STATUS.COMPLETED
        ? "Batch payment processed successfully"
        : finalStatus === BATCH_STATUS.PARTIAL_FAILED
          ? "Batch payment processed with partial failures"
          : "Batch payment failed",
      data: await BatchPayment.getDetailedByIdForUser(updatedBatch.id, userId),
      status: toResultStatus(finalStatus),
      results: results.filter(Boolean),
      succeededCount: successfulItems,
      failedCount: failedItems,
    };
  }

  async createAtomicBatchTransaction({ senderAddress, validItems, asset, assetIssuer, memo, userId }) {
    return KeyVaultService.withUserSecrets(userId, async (secrets) => {
      if (!secrets || secrets.length === 0) {
        throw new Error("At least one secret key is required for signing");
      }

      const multiSigInfo = await PaymentService.checkMultiSigRequirement(senderAddress);
      if (multiSigInfo.required && secrets.length < 2) {
        throw new Error(`Multi-signature account requires at least 2 signatures, but only ${secrets.length} provided`);
      }

      const senderAccount = await PaymentService.server.loadAccount(senderAddress);
      const transactionBuilder = new TransactionBuilder(senderAccount, {
        fee: String(STELLAR_BASE_FEE * validItems.length),
        networkPassphrase: PaymentService.networkPassphrase,
      });

      if (memo) {
        transactionBuilder.addMemo(Memo.text(memo));
      }

      const operationAsset = asset === "XLM" ? Asset.native() : new Asset(asset, assetIssuer);
      for (const item of validItems) {
        transactionBuilder.addOperation(
          Operation.payment({
            destination: item.recipientAddress,
            asset: operationAsset,
            amount: item.amount.toString(),
          })
        );
      }

      const transaction = transactionBuilder.setTimeout(30).build();
      const signedSecrets = new Set();

      for (const secret of secrets) {
        try {
          const keypair = Keypair.fromSecret(secret);
          transaction.sign(keypair);
          signedSecrets.add(keypair.publicKey());
        } catch (error) {
          throw new Error(`Invalid secret key: ${error.message}`);
        }
      }

      if (signedSecrets.size !== secrets.length) {
        throw new Error("Duplicate secret keys provided");
      }

      return transaction.toEnvelope().toXDR("base64");
    });
  }

  async failBatch(batchId, message, results) {
    const updatedBatch = await BatchPayment.update(batchId, {
      status: BATCH_STATUS.FAILED,
      processed_items: results.length,
      successful_items: 0,
      failed_items: results.length,
      failure_reason: message,
      results,
      completed_at: db.fn.now(),
    });

    await this.sendSummaryNotification(updatedBatch);
    return updatedBatch;
  }

  async sendSummaryNotification(batch) {
    try {
      if (!batch) {
        console.warn("sendSummaryNotification called with null/undefined batch");
        return;
      }
      // In a real app, this would use a NotificationService
      console.log(`Summary notification for batch ${batch.reference}:`);
      console.log(`Status: ${batch.status}`);
      console.log(`Successful: ${batch.successful_items}/${batch.total_items}`);
      console.log(`Failed: ${batch.failed_items}/${batch.total_items}`);

      // Emit event for real-time UI updates
      if (typeof publish === "function") {
        publish("batch:completed", {
          batchId: batch.id,
          userId: batch.user_id,
          reference: batch.reference,
          status: batch.status,
          successful: batch.successful_items,
          failed: batch.failed_items,
          total: batch.total_items,
        });
      }
    } catch (error) {
      console.error("Failed to send batch summary notification:", error);
    }
  }

  buildAtomicFailureResults(totalItems, validItems, failures) {
    const results = Array(totalItems).fill(null);

    for (const failure of failures) {
      results[failure.index] = failure;
    }

    for (const item of validItems) {
      results[item.index] = this.buildFailedResult(
        item.index,
        item,
        "Atomic batch processing requires every batch item to validate successfully"
      );
    }

    return results.filter(Boolean);
  }

  buildFailedResult(index, payment, error) {
    return {
      index,
      recipientTag: payment.recipientTag,
      amount: Number(payment.amount || 0),
      notes: payment.notes || null,
      status: "failed",
      error,
    };
  }

  createBatchReference() {
    return `BATCH-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  getFinalStatus(successfulItems, failedItems) {
    if (successfulItems > 0 && failedItems > 0) {
      return BATCH_STATUS.PARTIAL_FAILED;
    }

    if (successfulItems > 0) {
      return BATCH_STATUS.COMPLETED;
    }

    return BATCH_STATUS.FAILED;
  }

  getFailureStatusCode(error) {
    if (error instanceof BatchProcessingError) {
      return error.statusCode;
    }

    if (error.message?.includes("not found")) {
      return 404;
    }

    if (error.message?.includes("Insufficient funds")) {
      return 402;
    }

    if (PaymentService._isNetworkError(error)) {
      return 503;
    }

    return 400;
  }

  parseExtra(extra) {
    try {
      return JSON.parse(extra);
    } catch (error) {
      return {};
    }
  }
}

export default new BatchPaymentService();
