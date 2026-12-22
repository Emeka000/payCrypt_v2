import db from "../config/database.js";
import { publish } from "../config/redis.js";
import Escrow from "../models/Escrow.js";
import SorobanEscrowClient from "./SorobanEscrowClient.js";

export const ESCROW_CHANNEL = "escrow:updates";

const ADMIN_ROLES = ["admin", "super_admin"];
const RESOLUTIONS = ["released", "refunded"];

export class EscrowServiceError extends Error {
  constructor(code, message, statusCode) {
    super(message);
    this.name = "EscrowServiceError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

/**
 * Off-chain record of Soroban escrows.
 *
 * The contract holds the funds and decides who may dispute, resolve or refund.
 * A user's wallet signs those calls, so this service records a dispute or a
 * resolution only after reading the matching state from the contract; it never
 * reports a transition that has not happened on-chain.
 */
class EscrowService {
  /**
   * Record an escrow that is not funded yet. Call `markFunded` once the
   * depositor has created the contract escrow.
   */
  async createEscrow(userId, recipientTag, amount, token, lockPeriodDays, senderTag, { arbiterId = null } = {}) {
    if (!(Number(amount) > 0)) {
      throw new EscrowServiceError("ESCROW_INVALID_AMOUNT", "Amount must be positive", 400);
    }
    if (!(Number(lockPeriodDays) > 0)) {
      throw new EscrowServiceError("ESCROW_INVALID_LOCK_PERIOD", "Lock period must be positive", 400);
    }
    const recipient = await db("users").where({ tag: recipientTag }).first("id");
    if (!recipient) {
      throw new EscrowServiceError("ESCROW_RECIPIENT_NOT_FOUND", "Recipient tag not found", 404);
    }
    if (recipient.id === userId) {
      throw new EscrowServiceError("ESCROW_INVALID_RECIPIENT", "Cannot open an escrow with yourself", 400);
    }
    if (arbiterId !== null && [userId, recipient.id].includes(arbiterId)) {
      throw new EscrowServiceError("ESCROW_INVALID_ARBITER", "The arbiter cannot be a party to the escrow", 400);
    }

    const escrow = await Escrow.create({
      depositor_id: userId,
      beneficiary_id: recipient.id,
      arbiter_id: arbiterId,
      sender_tag: senderTag,
      recipient_tag: recipientTag,
      amount,
      token,
      status: "pending",
      expires_at: new Date(Date.now() + lockPeriodDays * 24 * 60 * 60 * 1000),
    });
    return { success: true, escrow };
  }

  /** Link the depositor's funded contract instance to a pending escrow. */
  async markFunded(escrowId, userId, contractAddress) {
    const escrow = await this.requireEscrow(escrowId);
    if (escrow.depositor_id !== userId) {
      throw new EscrowServiceError("ESCROW_UNAUTHORIZED", "Only the depositor can fund the escrow", 403);
    }
    await this.requireOnChainState(contractAddress, "Created");
    return this.transition(escrow, ["pending"], { status: "funded", contract_address: contractAddress }, "EscrowFunded");
  }

  /**
   * Record a dispute raised on-chain by the depositor or the beneficiary. The
   * contract only accepts `raise_dispute` before the deadline.
   */
  async raiseDispute(escrowId, userId, reason) {
    const escrow = await this.requireEscrow(escrowId);
    if (![escrow.depositor_id, escrow.beneficiary_id].includes(userId)) {
      throw new EscrowServiceError("ESCROW_UNAUTHORIZED", "Only the depositor or beneficiary can raise a dispute", 403);
    }
    if (!reason?.trim()) {
      throw new EscrowServiceError("ESCROW_REASON_REQUIRED", "A dispute reason is required", 400);
    }
    // The sweep may have mirrored the on-chain dispute before the party
    // reported it; only then can details be added to a disputed escrow.
    const from = escrow.disputed_by === null ? ["funded", "disputed"] : ["funded"];
    this.requireStatus(escrow, from);
    await this.requireOnChainState(escrow.contract_address, "Disputed");

    return this.transition(escrow, from, {
      status: "disputed",
      disputed_by: userId,
      dispute_reason: reason.trim(),
      disputed_at: escrow.disputed_at ?? new Date(),
    }, "EscrowDisputed");
  }

  /**
   * Record the arbiter's on-chain resolution. Callable by the escrow's arbiter
   * or an admin, but never by a party to the escrow.
   * @param {{id: number, role?: string}} user
   * @param {"released"|"refunded"} resolution
   */
  async resolveDispute(escrowId, user, resolution, note = null) {
    const escrow = await this.requireEscrow(escrowId);
    const isParty = [escrow.depositor_id, escrow.beneficiary_id].includes(user.id);
    if (isParty || (user.id !== escrow.arbiter_id && !ADMIN_ROLES.includes(user.role))) {
      throw new EscrowServiceError("ESCROW_UNAUTHORIZED", "Only the arbiter or an admin can resolve a dispute", 403);
    }
    if (!RESOLUTIONS.includes(resolution)) {
      throw new EscrowServiceError("ESCROW_INVALID_RESOLUTION", `Resolution must be one of: ${RESOLUTIONS.join(", ")}`, 400);
    }
    this.requireStatus(escrow, ["disputed"]);
    const onChain = await this.requireOnChainState(escrow.contract_address, "Resolved");
    if (onChain.resolution !== resolution) {
      throw new EscrowServiceError("ESCROW_RESOLUTION_MISMATCH", `The contract resolved this dispute as ${onChain.resolution}`, 409);
    }

    return this.transition(escrow, ["disputed"], {
      status: "resolved",
      resolution,
      resolution_note: note,
      resolved_by: user.id,
      resolved_at: new Date(),
    }, "EscrowResolved");
  }

  /**
   * Refund every expired escrow through the contract's permissionless
   * `refund_expired`. A failure is logged and retried by the next sweep.
   */
  async sweepExpiredEscrows({ now = new Date(), limit = 50 } = {}) {
    const claimed = await Escrow.claimExpired({ now, limit });
    const result = { total: claimed.length, refunded: 0, synced: 0, failed: 0 };

    for (const escrow of claimed) {
      try {
        result[await this.settleExpired(escrow)]++;
      } catch (error) {
        result.failed++;
        console.error(`Escrow #${escrow.id}: refund failed, will retry:`, error.message);
        await Escrow.transition(escrow.id, ["refunding"], { status: "funded" })
          .catch((err) => console.error(`Escrow #${escrow.id}: could not release claim:`, err.message));
      }
    }
    return result;
  }

  /** @returns {Promise<"refunded"|"synced">} */
  async settleExpired(escrow) {
    // Read first: anyone can refund on-chain, a party may have settled or
    // disputed it, and an earlier sweep may have crashed after submitting.
    const { state, resolution } = await SorobanEscrowClient.getState(escrow.contract_address);
    const now = new Date();
    const mirrored = {
      Released: [{ status: "released" }, "EscrowReleased"],
      Cancelled: [{ status: "cancelled" }, "EscrowRefunded", { reason: "cancelled" }],
      Disputed: [{ status: "disputed", disputed_at: now }, "EscrowDisputed"],
      Resolved: [{ status: "resolved", resolution, resolved_at: now }, "EscrowResolved"],
    }[state];
    if (mirrored) {
      await this.transition(escrow, ["refunding"], ...mirrored);
      return "synced";
    }

    const txHash = state === "Expired"
      ? null
      : await SorobanEscrowClient.refundExpired(escrow.contract_address);
    await this.transition(
      escrow, ["refunding"], { status: "refunded", refund_tx_hash: txHash }, "EscrowRefunded", { reason: "expired" }
    );
    return "refunded";
  }

  /** Get an escrow. Only its depositor, beneficiary and arbiter may see it. */
  async getEscrowDetails(escrowId, userId) {
    const escrow = await this.requireEscrow(escrowId);
    if (![escrow.depositor_id, escrow.beneficiary_id, escrow.arbiter_id].includes(userId)) {
      throw new EscrowServiceError("ESCROW_NOT_FOUND", "Escrow not found", 404);
    }
    return { success: true, escrow };
  }

  /** Get all escrows a user takes part in. */
  async getUserEscrows(userId, status = null) {
    const escrows = await Escrow.findByUser(userId, status);
    return { success: true, count: escrows.length, escrows };
  }

  async requireEscrow(escrowId) {
    const escrow = await Escrow.findById(escrowId);
    if (!escrow) throw new EscrowServiceError("ESCROW_NOT_FOUND", "Escrow not found", 404);
    return escrow;
  }

  requireStatus(escrow, allowed) {
    if (!allowed.includes(escrow.status)) {
      throw new EscrowServiceError("ESCROW_INVALID_STATE", `Not allowed while the escrow is ${escrow.status}`, 409);
    }
  }

  async requireOnChainState(contractAddress, expected) {
    const onChain = await SorobanEscrowClient.getState(contractAddress);
    if (onChain.state !== expected) {
      throw new EscrowServiceError("ESCROW_CHAIN_STATE_MISMATCH", `Expected the contract to be ${expected}, but it is ${onChain.state}`, 409);
    }
    return onChain;
  }

  /** Apply a guarded status change and publish its event. */
  async transition(escrow, from, patch, event, details = {}) {
    const updated = await Escrow.transition(escrow.id, from, patch);
    if (!updated) {
      throw new EscrowServiceError("ESCROW_INVALID_STATE", "The escrow changed state concurrently", 409);
    }
    await publish(ESCROW_CHANNEL, {
      event,
      escrowId: updated.id,
      depositorId: updated.depositor_id,
      beneficiaryId: updated.beneficiary_id,
      amount: updated.amount,
      token: updated.token,
      status: updated.status,
      ...(updated.resolution && { resolution: updated.resolution }),
      ...details,
    });
    return updated;
  }
}

export default new EscrowService();
