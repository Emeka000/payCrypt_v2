import {
  Account, BASE_FEE, Contract, Keypair, TransactionBuilder, rpc, scValToNative,
} from "@stellar/stellar-sdk";

const REQUIRED_ENV = ["SOROBAN_RPC_URL", "SOROBAN_NETWORK_PASSPHRASE", "ESCROW_KEEPER_SECRET"];

/**
 * Talks to deployed `contracts/escrow` instances.
 *
 * The keeper account only pays fees: `refund_expired` is permissionless and can
 * only send funds to the escrow's creator, so the key has no authority over
 * escrowed funds.
 */
class SorobanEscrowClient {
  isConfigured() {
    return REQUIRED_ENV.every((name) => process.env[name]);
  }

  connect() {
    const missing = REQUIRED_ENV.filter((name) => !process.env[name]);
    if (missing.length > 0) {
      throw new Error(`Soroban escrow client is not configured: set ${missing.join(", ")}`);
    }
    const url = process.env.SOROBAN_RPC_URL;
    return {
      server: new rpc.Server(url, { allowHttp: url.startsWith("http://") }),
      keeper: Keypair.fromSecret(process.env.ESCROW_KEEPER_SECRET),
    };
  }

  buildCall(account, contractAddress, method) {
    return new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: process.env.SOROBAN_NETWORK_PASSPHRASE,
    })
      .addOperation(new Contract(contractAddress).call(method))
      .setTimeout(60)
      .build();
  }

  async read(contractAddress, method) {
    const { server, keeper } = this.connect();
    // Simulation does not check the sequence number, so no account lookup.
    const account = new Account(keeper.publicKey(), "0");
    const result = await server.simulateTransaction(this.buildCall(account, contractAddress, method));
    if (rpc.Api.isSimulationError(result)) {
      throw new Error(`Escrow ${method} simulation failed: ${result.error}`);
    }
    return scValToNative(result.result.retval);
  }

  /**
   * Read the escrow's on-chain state.
   * @returns {Promise<{state: string, resolution: "released"|"refunded"|null}>}
   *   `state` is the contract's `EscrowState` variant name.
   */
  async getState(contractAddress) {
    // Soroban encodes a unit enum variant as a one-element vector.
    const [state] = (await this.read(contractAddress, "get")).state;
    if (state !== "Resolved") return { state, resolution: null };

    const [status] = (await this.read(contractAddress, "get_dispute")).status;
    return { state, resolution: status.toLowerCase() };
  }

  /**
   * Submit `refund_expired` and wait for it to be applied.
   * @returns {Promise<string>} transaction hash
   */
  async refundExpired(contractAddress) {
    const { server, keeper } = this.connect();
    const account = await server.getAccount(keeper.publicKey());
    // Throws if the call would fail, such as before the on-chain deadline.
    const tx = await server.prepareTransaction(this.buildCall(account, contractAddress, "refund_expired"));
    tx.sign(keeper);

    const sent = await server.sendTransaction(tx);
    if (sent.status !== "PENDING" && sent.status !== "DUPLICATE") {
      throw new Error(`Escrow refund was not accepted: ${sent.status}`);
    }
    const result = await server.pollTransaction(sent.hash, { attempts: 30 });
    if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
      throw new Error(`Escrow refund ${sent.hash} not confirmed: ${result.status}`);
    }
    return sent.hash;
  }
}

export default new SorobanEscrowClient();
