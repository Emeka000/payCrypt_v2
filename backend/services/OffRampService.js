import db from "../config/database.js";
import Withdrawal from "../models/Withdrawal.js";
import Balance from "../models/Balance.js";
import BankAccount from "../models/BankAccount.js";
import Token from "../models/Token.js";
import PaystackService from "./PaystackService.js";
import MonnifyService from "./MonnifyService.js";
import ExchangeRateService from "./exchange-rate-api.js";
import { publish } from "../config/redis.js";
import NotificationService from "./NotificationService.js";
import CircuitBreakerService from "./CircuitBreakerService.js";
import * as Sentry from "@sentry/node";

// Failure-rate alert: fire when more than 5% of transfer attempts fail within a
// 5-minute window. Requires a minimum sample so one early failure can't page.
const FAILURE_WINDOW_MS = 5 * 60 * 1000;
const FAILURE_RATE_THRESHOLD = 0.05;
const FAILURE_RATE_MIN_SAMPLE = 20;

// Errors caused by the caller's input or account state. Anything else is a 500.
const clientError = (message) => Object.assign(new Error(message), { statusCode: 400 });

class OffRampService {
  constructor() {
    // Per-process sliding window of transfer outcomes: { at, ok }
    this._outcomes = [];
    this._lastAlertAt = 0;
  }
  /**
   * Orchestrate a withdrawal from crypto to fiat bank account
   * @param {Object} params { userId, tokenId, bankAccountId, amountCrypto }
   * @returns {Promise<Object>} Withdrawal record
   */
  async initiateWithdrawal({ userId, tokenId, bankAccountId, amountCrypto }) {
    const trx = await db.transaction();

    try {
      // 1. Validate inputs and fetch entities
      const [bankAccount, token, balance] = await Promise.all([
        BankAccount.findById(bankAccountId),
        Token.findById(tokenId),
        Balance.findByUserIdAndTokenId(userId, tokenId)
      ]);

      if (!bankAccount || bankAccount.user_id !== userId) {
        throw clientError("Invalid bank account");
      }
      if (!token) throw clientError("Invalid token");
      if (!balance || parseFloat(balance.amount) < amountCrypto) {
        throw clientError("Insufficient balance");
      }

      // 2. Calculate conversion and fees
      const rates = await ExchangeRateService.getRates();
      const ngnRate = rates.NGN || 1600; // Fallback if NGN not in rates
      const tokenPriceUsd = token.price || 0;
      
      const amountUsd = amountCrypto * tokenPriceUsd;
      const amountFiat = amountUsd * ngnRate;
      
      // Fee: 1% of fiat amount, min 50 NGN
      const fee = Math.max(amountFiat * 0.01, 50);
      const netAmountFiat = amountFiat - fee;

      if (netAmountFiat <= 0) {
        throw clientError("Withdrawal amount too small to cover fees");
      }

      // 3. Create withdrawal record (pending) and debit crypto balance atomically
      const withdrawalData = {
        user_id: userId,
        token_id: tokenId,
        bank_account_id: bankAccountId,
        amount_crypto: amountCrypto,
        amount_fiat: netAmountFiat,
        currency: 'NGN',
        fee: fee,
        exchange_rate: ngnRate * tokenPriceUsd,
        provider: 'paystack', // Start with Paystack
        status: 'pending'
      };

      const withdrawal = await Withdrawal.create(withdrawalData, trx);
      await Balance.debit(balance.id, amountCrypto, trx);

      await trx.commit();

      // 4. Initiate transfer via Paystack (async, non-blocking for DB trx)
      this._processTransfer(withdrawal.id).catch(err => {
        console.error(`Background transfer processing failed for withdrawal ${withdrawal.id}:`, err.message);
      });

      return withdrawal;

    } catch (error) {
      await trx.rollback();
      console.error("Off-ramp initiation failed:", error.message);
      throw error;
    }
  }

  /**
   * Internal method to process the transfer via providers
   * @private
   */
  async _processTransfer(withdrawalId) {
    const withdrawal = await Withdrawal.findById(withdrawalId);
    if (!withdrawal) return;

    try {
      await Withdrawal.updateStatus(withdrawalId, 'processing', 'Initiating transfer via Paystack');

      // Breaker-open rejections also land here and count as failures.
      const update = await CircuitBreakerService.fire('offRamp', () => this._dispatchTransfer(withdrawal));
      await Withdrawal.update(withdrawalId, update);
      this._recordOutcome(true);
    } catch (error) {
      this._recordOutcome(false);
      console.error(`Off-ramp transfer failed for withdrawal ${withdrawalId}:`, error.message);
      await this._handleTransferFailure(withdrawalId, error.message);
    }
  }

  /**
   * Try Paystack first, then Monnify. Returns the withdrawal fields to persist.
   * Throws only when every provider has failed.
   * @private
   */
  async _dispatchTransfer(withdrawal) {
    try {
      const recipientCode = await PaystackService.createTransferRecipient({
        name: withdrawal.account_name || withdrawal.user_tag,
        account_number: withdrawal.account_number,
        bank_code: withdrawal.bank_code
      });

      const transfer = await PaystackService.initiateTransfer({
        amount: withdrawal.amount_fiat,
        recipient: recipientCode,
        reference: `WTH-${withdrawal.id}-${Date.now()}`,
        reason: `Tagged Withdrawal - ${withdrawal.user_tag}`
      });

      return {
        provider: 'paystack',
        provider_reference: transfer.reference,
        transfer_code: transfer.transfer_code,
        status: 'processing',
        status_message: 'Paystack transfer initiated'
      };
    } catch (paystackError) {
      console.warn(`Paystack transfer failed for withdrawal ${withdrawal.id}, falling back to Monnify:`, paystackError.message);

      const transfer = await MonnifyService.initiateDisbursement({
        amount: withdrawal.amount_fiat,
        reference: `WTH-MOC-${withdrawal.id}-${Date.now()}`,
        narration: `Tagged Withdrawal - ${withdrawal.user_tag}`,
        destinationBankCode: withdrawal.bank_code,
        destinationAccountNumber: withdrawal.account_number
      });

      return {
        provider: 'monnify',
        provider_reference: transfer.reference,
        status: 'processing',
        status_message: 'Monnify transfer initiated (Paystack fallback)'
      };
    }
  }

  /**
   * Record a transfer outcome and alert when the 5-minute failure rate exceeds the threshold.
   * State is per process; with multiple instances each one alerts on its own sample.
   * @private
   */
  _recordOutcome(ok) {
    const now = Date.now();
    this._outcomes.push({ at: now, ok });

    const cutoff = now - FAILURE_WINDOW_MS;
    while (this._outcomes.length && this._outcomes[0].at < cutoff) {
      this._outcomes.shift();
    }

    const total = this._outcomes.length;
    if (total < FAILURE_RATE_MIN_SAMPLE) return;

    const failures = this._outcomes.filter((o) => !o.ok).length;
    const failureRate = failures / total;
    if (failureRate <= FAILURE_RATE_THRESHOLD) return;
    if (now - this._lastAlertAt < FAILURE_WINDOW_MS) return;

    this._lastAlertAt = now;
    const message = `Off-ramp failure rate ${(failureRate * 100).toFixed(1)}% exceeds 5% over 5 minutes`;
    console.error(message, { failures, total });
    Sentry.captureMessage(message, {
      level: 'error',
      tags: { component: 'off-ramp', alert: 'failure-rate' },
      extra: { failures, total, failureRate }
    });
  }

  /**
   * Handle transfer failure: record error and refund crypto balance
   * @private
   */
  async _handleTransferFailure(withdrawalId, errorMessage) {
    const trx = await db.transaction();
    try {
      const withdrawal = await Withdrawal.findById(withdrawalId, trx);
      if (!withdrawal || withdrawal.status === 'failed' || withdrawal.status === 'reversed') {
        await trx.commit();
        return;
      }

      // 1. Update status to failed
      await Withdrawal.updateStatus(withdrawalId, 'failed', errorMessage, trx);

      // 2. Refund crypto balance
      const balance = await Balance.findByUserIdAndTokenId(withdrawal.user_id, withdrawal.token_id);
      if (balance) {
        await Balance.credit(balance.id, withdrawal.amount_crypto, trx);
        // Mark as reversed
        await Withdrawal.updateStatus(withdrawalId, 'reversed', `${errorMessage} (Refunded)`, trx);
      }

      await trx.commit();

      // 3. Notify user
      await publish('notifications:withdrawals', {
        userId: withdrawal.user_id,
        status: 'failed',
        amountCrypto: withdrawal.amount_crypto,
        symbol: withdrawal.token_symbol,
        message: `Withdrawal failed: ${errorMessage}. Funds have been refunded to your balance.`
      });

    } catch (error) {
      await trx.rollback();
      console.error(`Refund failed for withdrawal ${withdrawalId}:`, error.message);
    }
  }

  /**
   * Handle webhook status updates
   * @param {string} provider 'paystack' or 'monnify'
   * @param {Object} data Webhook data
   */
  async handleWebhook(provider, reference, status, details = {}) {
    const withdrawal = await Withdrawal.findByReference(reference);
    if (!withdrawal) return;

    if (status === 'success' || status === 'SUCCESSFUL') {
      await Withdrawal.updateStatus(withdrawal.id, 'completed', 'Funds delivered successfully');
      
      await publish('notifications:withdrawals', {
        userId: withdrawal.user_id,
        status: 'completed',
        amountFiat: withdrawal.amount_fiat,
        currency: withdrawal.currency,
        message: `Your withdrawal of ${withdrawal.amount_fiat} ${withdrawal.currency} has been delivered.`
      });

      NotificationService.sendToUser(withdrawal.user_id,
        "Withdrawal Completed",
        `Your withdrawal of ${withdrawal.amount_fiat} ${withdrawal.currency} has been delivered successfully.`,
        { type: "transaction_notifications", withdrawal_id: String(withdrawal.id) }
      ).catch(err => console.error('FCM push error (withdrawal):', err.message));
    } else if (status === 'failed' || status === 'FAILED' || status === 'reversed') {
      await this._handleTransferFailure(withdrawal.id, details.message || 'Transfer failed at provider');
    }
  }
}

export default new OffRampService();
