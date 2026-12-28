import type { PaymentTransaction } from '../types/payments';
import type { ProofResult } from '../lib/zkProver';
import { CONTRACTS, isPoolDeployed } from '../config/contracts';
import {
  DEMO_SANCTIONED_RECIPIENT,
  RegisterMatchError,
  confirmationTimeoutError,
  describeFailure,
  signatureError,
} from '../lib/sendPayment';

export interface ProofGenerationStep {
  label: string;
  status: 'idle' | 'generating' | 'success' | 'failed';
  message?: string;
}

type ProgressCallback = (status: 'generating' | 'success' | 'failed', message?: string) => void;

export interface PaymentOptions {
  /** Demo toggle: force the recipient onto the sanctions register */
  simulateFailure?: boolean;
  /** Connected Freighter wallet (proof balance source + tx sender) */
  walletAddress?: string | null;
  /** Freighter's active network — on-chain submission requires testnet */
  network?: 'mainnet' | 'testnet';
}

/**
 * Demo sanctions register. In production this list is published by the
 * compliance authority; here it is one made-up address, used as the circuit's
 * sanctions_list input. The contracts pin its commitment, so it cannot be updated.
 * The circuit takes exactly 10 entries — unused slots are filled with
 * reserved sentinel values no 31-byte address hash can collide with.
 */
const SANCTIONED_ADDRESSES = [DEMO_SANCTIONED_RECIPIENT];
const SANCTIONS_LIST_SIZE = 10;

/**
 * Fallback balance (in stroops) for the range proof when no wallet is
 * connected or Horizon is unreachable. 10,000,000 XLM.
 */
const FALLBACK_BALANCE_STROOPS = 10_000_000n * 10_000_000n;

/** Amounts are proven and transferred in stroops (1 XLM = 10^7 stroops). */
function toStroops(amount: number): bigint {
  return BigInt(Math.round(amount * 1e7));
}

// The prover and circuit artifacts are heavy (WASM + ACIR), so they are
// loaded lazily on first proof rather than in the initial bundle.
async function loadProver() {
  return import('../lib/zkProver');
}

async function buildSanctionsList(extraSanctioned?: string): Promise<string[]> {
  const { hashToField } = await loadProver();
  const flagged = extraSanctioned
    ? [...SANCTIONED_ADDRESSES, extraSanctioned]
    : SANCTIONED_ADDRESSES;
  const hashes = await Promise.all(flagged.map(hashToField));
  const fillers = Array.from(
    { length: SANCTIONS_LIST_SIZE - hashes.length },
    (_, i) => '0x' + (BigInt(0xdead0000) + BigInt(i)).toString(16)
  );
  return [...hashes, ...fillers];
}

/** Real XLM balance (in stroops) of the connected wallet via Horizon. */
async function fetchBalanceStroops(walletAddress: string): Promise<bigint> {
  const res = await fetch(`${CONTRACTS.horizonUrl}/accounts/${walletAddress}`);
  if (!res.ok) throw new Error(`Horizon returned ${res.status}`);
  const account = await res.json();
  const native = account.balances?.find(
    (b: { asset_type: string; balance: string }) => b.asset_type === 'native'
  );
  if (!native) throw new Error('No native balance on account');
  return toStroops(parseFloat(native.balance));
}

/** Guard: the shielded pool flow requires the pool contract to be deployed. */
function requirePool(): string {
  if (!CONTRACTS.pool) {
    throw new Error(
      'Shielded pool is not deployed yet. Deploy arcanum_pool and set CONTRACTS.pool in src/config/contracts.ts.'
    );
  }
  return CONTRACTS.pool;
}

/**
 * Build → simulate (prepare) → sign in Freighter → submit → poll to finality.
 * Shared by every pool operation. Simulation attaches auth + resource fees and
 * is where an invalid proof or insufficient balance is rejected before signing.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function submitPoolOp(
  operation: any,
  sourceAddress: string,
  onProgress: ProgressCallback,
  successMsg: string
): Promise<{ txHash: string; ledgerIndex: number }> {
  const [sdk, freighter] = await Promise.all([
    import('@stellar/stellar-sdk'),
    import('@stellar/varial-sdk'),
  ]);
  const { TransactionBuilder, BASE_FEE, rpc } = sdk;

  const server = new rpc.Server(CONTRACTS.sorobanRpcUrl);
  const account = await server.getAccount(sourceAddress);

  const tx = new TransactionBuilder(account, {
    fee: (Number(BASE_FEE) * 10).toString(),
    networkPassphrase: CONTRACTS.networkPassphrase,
  })
    .addOperation(operation)
    .setTimeout(120)
    .build();

  const prepared = await server.prepareTransaction(tx);

  onProgress('generating', 'Awaiting signature in Varial...');
  const signed = await freighter.signTransaction(prepared.toXDR(), {
    networkPassphrase: CONTRACTS.networkPassphrase,
    address: sourceAddress,
  });
  if (signed.error || !signed.signedTxXdr) {
    const error = signatureError(signed.error);
    onProgress('failed', error.message);
    throw error;
  }

  onProgress('generating', 'Submitting to Stellar testnet...');
  const sendResponse = await server.sendTransaction(
    TransactionBuilder.fromXDR(signed.signedTxXdr, CONTRACTS.networkPassphrase)
  );
  if (sendResponse.status === 'ERROR') {
    onProgress('failed', 'Transaction rejected by the network.');
    throw new Error('Transaction submission failed');
  }

  const deadline = Date.now() + 60_000;
  for (;;) {
    const result = await server.getTransaction(sendResponse.hash);
    if (result.status === 'SUCCESS') {
      onProgress('success', successMsg);
      return { txHash: sendResponse.hash, ledgerIndex: result.ledger };
    }
    if (result.status === 'FAILED') {
      onProgress('failed', 'Transaction reverted on-chain — no balances changed.');
      throw new Error('Pool operation failed on-chain');
    }
    if (Date.now() > deadline) {
      onProgress('failed', 'Timed out waiting for confirmation.');
      throw confirmationTimeoutError(sendResponse.hash);
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
}

/**
 * Proof and Stellar integration service.
 * Proof generation is REAL (Noir + UltraHonk, keccak transcript, in the
 * browser) and verification is REAL and ON-CHAIN: the ARCANUM Verifier Soroban
 * contract on testnet verifies both proofs and executes the transfer
 * atomically — if either proof fails, no funds move.
 */
export const stellarZkService = {
  /**
   * Generates a real compliance proof: the recipient's hash is proven to differ
   * from every entry of the demo sanctions list. The recipient hash is a public
   * input. Throws if the recipient is on the list — the
   * circuit constraint itself fails, no proof can be produced.
   */
  async generateComplianceProof(
    recipientAddress: string,
    onProgress: ProgressCallback,
    options?: PaymentOptions
  ): Promise<ProofResult> {
    onProgress('generating', 'Hashing recipient and checking the demo sanctions register...');
    const { generateProof, hashToField } = await loadProver();
    const { default: complianceCircuit } = await import('../circuits/compliance_circuit.json');

    // Demo triggers: addresses containing SANCTION (or the simulate-failure
    // toggle) are treated as present on the demo register.
    const isFlagged =
      options?.simulateFailure || recipientAddress.toUpperCase().includes('SANCTION');

    const recipient_hash = await hashToField(recipientAddress);
    const sanctions_list = await buildSanctionsList(isFlagged ? recipientAddress : undefined);

    try {
      const proof = await generateProof(complianceCircuit as never, {
        recipient_hash,
        sanctions_list,
      });
      onProgress('success', 'Compliance proof generated. Address not on the demo register.');
      return proof;
    } catch (err) {
      // The prover also throws when it can't load or run, which is not a match.
      if (!sanctions_list.includes(recipient_hash)) {
        onProgress('failed', describeFailure(err).message);
        throw err;
      }
      onProgress('failed', 'Address matched the demo sanctions register. Transaction blocked.');
      throw new RegisterMatchError();
    }
  },

  /**
   * Generates a real range proof: amount >= 1 stroop and amount <= balance. The
   * amount is a public input. The balance is supplied by this client (from
   * Horizon, or a fallback) and the contract cannot check it.
   */
  async generateConfidentialAmountProof(
    amount: number,
    onProgress: ProgressCallback,
    options?: PaymentOptions
  ): Promise<ProofResult> {
    onProgress('generating', 'Proving the amount is within the stated balance...');
    const { generateProof } = await loadProver();
    const { default: amountCircuit } = await import('../circuits/amount_circuit.json');

    let balance = FALLBACK_BALANCE_STROOPS;
    if (options?.walletAddress) {
      try {
        balance = await fetchBalanceStroops(options.walletAddress);
      } catch (err) {
        console.warn('Horizon balance fetch failed, using fallback balance:', err);
      }
    }

    const stroops = toStroops(amount);
    try {
      const proof = await generateProof(amountCircuit as never, {
        amount: stroops.toString(),
        balance: balance.toString(),
        min_amount: '1',
      });
      onProgress('success', 'Amount proven to be within the stated balance.');
      return proof;
    } catch (err) {
      const error =
        stroops > balance
          ? new Error('The amount is more than your available balance.')
          : stroops < 1n
            ? new Error('The amount is too small to send.')
            : err;
      onProgress('failed', describeFailure(error).message);
      throw error;
    }
  },

  /**
   * Submits both proofs to the ARCANUM Verifier Soroban contract on testnet.
   * The contract verifies the UltraHonk proofs on-chain and, only if both
   * hold, transfers the amount (native XLM) from sender to recipient.
   * The user signs the transaction in the Freighter popup.
   */
  async verifyOnStellar(
    complianceProof: ProofResult,
    amountProof: ProofResult,
    payment: { sender: string; recipient: string; amount: number },
    onProgress: ProgressCallback
  ): Promise<{ txHash: string; ledgerIndex: number }> {
    onProgress('generating', 'Building Soroban transaction for on-chain proof verification...');

    const [{ publicInputsToBytes }, sdk, freighter] = await Promise.all([
      loadProver(),
      import('@stellar/stellar-sdk'),
      import('@stellar/varial-sdk'),
    ]);
    const { Contract, TransactionBuilder, Address, nativeToScVal, BASE_FEE, rpc } = sdk;

    const server = new rpc.Server(CONTRACTS.sorobanRpcUrl);
    const account = await server.getAccount(payment.sender);

    const contract = new Contract(CONTRACTS.verifier);
    const operation = contract.call(
      'verify_payment',
      Address.fromString(payment.sender).toScVal(),
      Address.fromString(payment.recipient).toScVal(),
      Address.fromString(CONTRACTS.nativeToken).toScVal(),
      nativeToScVal(toStroops(payment.amount), { type: 'i128' }),
      nativeToScVal(publicInputsToBytes(complianceProof.publicInputs), { type: 'bytes' }),
      nativeToScVal(complianceProof.proof, { type: 'bytes' }),
      nativeToScVal(publicInputsToBytes(amountProof.publicInputs), { type: 'bytes' }),
      nativeToScVal(amountProof.proof, { type: 'bytes' })
    );

    const tx = new TransactionBuilder(account, {
      fee: (Number(BASE_FEE) * 10).toString(),
      networkPassphrase: CONTRACTS.networkPassphrase,
    })
      .addOperation(operation)
      .setTimeout(120)
      .build();

    // Simulation attaches the auth entries and resource fees — and is also
    // where an invalid proof gets rejected before the user signs anything.
    const prepared = await server.prepareTransaction(tx);

    onProgress('generating', 'Awaiting signature in Varial...');
    const signed = await freighter.signTransaction(prepared.toXDR(), {
      networkPassphrase: CONTRACTS.networkPassphrase,
      address: payment.sender,
    });
    if (signed.error || !signed.signedTxXdr) {
      const error = signatureError(signed.error);
      onProgress('failed', error.message);
      throw error;
    }

    onProgress('generating', 'Submitting to Stellar testnet and verifying proofs on-chain...');
    const sendResponse = await server.sendTransaction(
      TransactionBuilder.fromXDR(signed.signedTxXdr, CONTRACTS.networkPassphrase)
    );
    if (sendResponse.status === 'ERROR') {
      onProgress('failed', 'Transaction rejected by the network.');
      throw new Error('Transaction submission failed');
    }

    // Poll until the transaction lands in a ledger
    const deadline = Date.now() + 60_000;
    for (;;) {
      const result = await server.getTransaction(sendResponse.hash);
      if (result.status === 'SUCCESS') {
        onProgress(
          'success',
          `Proofs verified on-chain by ${CONTRACTS.verifier.slice(0, 8)}…. Funds transferred.`
        );
        return { txHash: sendResponse.hash, ledgerIndex: result.ledger };
      }
      if (result.status === 'FAILED') {
        onProgress('failed', 'On-chain proof verification failed. Transaction reverted — no funds moved.');
        throw new Error('On-chain verification failed');
      }
      if (Date.now() > deadline) {
        onProgress('failed', 'Timed out waiting for transaction confirmation.');
        throw confirmationTimeoutError(sendResponse.hash);
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  },

  /**
   * SHIELDED POOL (Phase 5): moves internal balances without a token transfer.
   * This does not hide anything: call arguments and stored balances are public.
   * Requires `CONTRACTS.pool` to be set (post-deploy); until then these throw.
   */

  /** Move XLM into the pool, crediting the caller's internal shielded balance. */
  async depositToPool(
    from: string,
    amount: number,
    onProgress: ProgressCallback
  ): Promise<{ txHash: string; ledgerIndex: number }> {
    const poolId = requirePool();
    const sdk = await import('@stellar/stellar-sdk');
    const { Contract, Address, nativeToScVal } = sdk;

    const operation = new Contract(poolId).call(
      'deposit',
      Address.fromString(from).toScVal(),
      nativeToScVal(toStroops(amount), { type: 'i128' })
    );
    onProgress('generating', 'Depositing into the shielded pool...');
    return submitPoolOp(
      operation,
      from,
      onProgress,
      'Deposit confirmed. Funds are now in your pool balance.'
    );
  },

  /**
   * Verify both proofs on-chain, then move value between internal pool
   * balances. No token transfer is made, but sender, recipient and amount are
   * public call arguments.
   */
  async shieldedTransfer(
    complianceProof: ProofResult,
    amountProof: ProofResult,
    payment: { sender: string; recipient: string; amount: number },
    onProgress: ProgressCallback
  ): Promise<{ txHash: string; ledgerIndex: number }> {
    const poolId = requirePool();
    const [{ publicInputsToBytes }, sdk] = await Promise.all([
      loadProver(),
      import('@stellar/stellar-sdk'),
    ]);
    const { Contract, Address, nativeToScVal } = sdk;

    onProgress('generating', 'Building shielded transfer (no token transfer will be made)...');
    const operation = new Contract(poolId).call(
      'shielded_transfer',
      Address.fromString(payment.sender).toScVal(),
      Address.fromString(payment.recipient).toScVal(),
      nativeToScVal(toStroops(payment.amount), { type: 'i128' }),
      nativeToScVal(publicInputsToBytes(complianceProof.publicInputs), { type: 'bytes' }),
      nativeToScVal(complianceProof.proof, { type: 'bytes' }),
      nativeToScVal(publicInputsToBytes(amountProof.publicInputs), { type: 'bytes' }),
      nativeToScVal(amountProof.proof, { type: 'bytes' })
    );
    return submitPoolOp(
      operation,
      payment.sender,
      onProgress,
      'Shielded transfer settled inside the pool. No token transfer was made, and call arguments are visible.'
    );
  },

  /** Release value from the caller's internal balance to a wallet. */
  async withdrawFromPool(
    owner: string,
    amount: number,
    recipient: string,
    onProgress: ProgressCallback
  ): Promise<{ txHash: string; ledgerIndex: number }> {
    const poolId = requirePool();
    const sdk = await import('@stellar/stellar-sdk');
    const { Contract, Address, nativeToScVal } = sdk;

    const operation = new Contract(poolId).call(
      'withdraw',
      Address.fromString(owner).toScVal(),
      nativeToScVal(toStroops(amount), { type: 'i128' }),
      Address.fromString(recipient).toScVal()
    );
    onProgress('generating', 'Withdrawing from the shielded pool...');
    return submitPoolOp(
      operation,
      owner,
      onProgress,
      'Withdrawal confirmed. Funds released to the recipient wallet.'
    );
  },

  /** Read an address's shielded balance (in XLM) via simulation — no signature. */
  async getShieldedBalance(address: string): Promise<number> {
    const poolId = requirePool();
    const sdk = await import('@stellar/stellar-sdk');
    const { Contract, Address, TransactionBuilder, BASE_FEE, rpc, scValToNative } = sdk;

    const server = new rpc.Server(CONTRACTS.sorobanRpcUrl);
    const account = await server.getAccount(address);
    const operation = new Contract(poolId).call(
      'get_shielded_balance',
      Address.fromString(address).toScVal()
    );
    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: CONTRACTS.networkPassphrase,
    })
      .addOperation(operation)
      .setTimeout(60)
      .build();

    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      throw new Error(sim.error);
    }
    const retval = sim.result?.retval;
    const raw = retval ? (scValToNative(retval) as bigint | number) : 0n;
    return Number(raw) / 1e7;
  },

  /**
   * Combined workflow for sending a payment: two proofs in
   * the browser, then one Soroban transaction that verifies both on-chain and
   * settles the transfer.
   */
  async submitConfidentialPayment(
    recipient: string,
    amount: number,
    memo: string,
    currency: string,
    onStepChange: (stepIndex: number, status: 'generating' | 'success' | 'failed', msg?: string) => void,
    options?: PaymentOptions
  ): Promise<PaymentTransaction> {
    try {
      if (!options?.walletAddress) {
        onStepChange(0, 'failed', 'No wallet connected.');
        throw new Error('Connect a Varial wallet before sending');
      }
      if (options.network && options.network !== 'testnet') {
        onStepChange(0, 'failed', 'Switch Varial to TESTNET — the verifier contract lives there.');
        throw new Error('Wrong network: switch Varial to testnet');
      }

      // Step 1: Compliance
      const compProof = await this.generateComplianceProof(
        recipient,
        (status, msg) => onStepChange(0, status, msg),
        options
      );

      // Step 2: Amount Proof
      const amtProof = await this.generateConfidentialAmountProof(
        amount,
        (status, msg) => onStepChange(1, status, msg),
        options
      );

      // Step 3: On-chain verification + settlement.
      // If the shielded pool is deployed AND the sender has enough internal
      // balance, route through it, which skips the token transfer. Otherwise
      // fall back to the direct transfer so the flow never
      // breaks for a sender who hasn't deposited yet.
      const sender = options.walletAddress;
      let routedThroughPool = false;
      if (isPoolDeployed()) {
        const shielded = await this.getShieldedBalance(sender).catch(() => 0);
        routedThroughPool = shielded >= amount;
      }

      const stellarResult = routedThroughPool
        ? await this.shieldedTransfer(
            compProof,
            amtProof,
            { sender, recipient, amount },
            (status, msg) => onStepChange(2, status, msg)
          )
        : await this.verifyOnStellar(
            compProof,
            amtProof,
            { sender, recipient, amount },
            (status, msg) => onStepChange(2, status, msg)
          );

      let proofHash = 'unavailable';
      try {
        const { rpc, scValToNative } = await import('@stellar/stellar-sdk');
        const server = new rpc.Server(CONTRACTS.sorobanRpcUrl);
        const confirmed = await server.getTransaction(stellarResult.txHash);
        if (confirmed.status === 'SUCCESS' && confirmed.returnValue) {
          const bytes: unknown = scValToNative(confirmed.returnValue);
          if (bytes instanceof Uint8Array && bytes.length === 32) {
            proofHash = '0x' + Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
          }
        }
      } catch {
        // A missing return value must not turn a confirmed payment into a failure.
      }
      // Assemble final transaction with the real proof artifacts
      const newTx: PaymentTransaction = {
        id: 'tx_' + stellarResult.txHash.slice(0, 8),
        timestamp: new Date().toISOString(),
        type: 'Sent',
        counterparty: recipient,
        counterpartyMasked: recipient.slice(0, 4) + '...' + recipient.slice(-4),
        amount: amount,
        amountMasked: '••••••••••',
        currency: currency,
        complianceStatus: 'Compliant',
        proofVerified: true,
        zkProofHash: proofHash,
        stellarTxHash: stellarResult.txHash,
        isPrivate: true,
        viaShieldedPool: routedThroughPool,
        memo: memo || (routedThroughPool ? 'Shielded pool transfer' : 'Institutional transfer')
      };

      return newTx;
    } catch (error) {
      console.error('Confidential payment failed:', error);
      throw error;
    }
  },

  /**
   * Mock-up only: no encryption or keys exist, so this changes nothing on-chain.
   */
  async setAuditorAccess(auditorId: string, grant: boolean): Promise<boolean> {
    console.log(`Setting access for ${auditorId} to ${grant}`);
    await new Promise((resolve) => setTimeout(resolve, 400));
    return grant;
  }
};
