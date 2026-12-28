// Testnet only. Refund it with Friendbot after a testnet reset.
export const DEMO_CLEAR_RECIPIENT = 'GBCSMVP2AGOAMVTGRWTPQ6HIN5A3HM4XHXP2RSVZZPEE4G2KCWEIPIRL';

/**
 * The one address on the demo register. It is not a real Stellar key, and its
 * hash is pinned in the deployed contracts, so it must not change.
 */
export const DEMO_SANCTIONED_RECIPIENT = 'GBOFAC_SANCTIONED_ADDRESS_TEST_1234567890';

/** Error code Varial returns when the user declines a request. */
const VARIAL_DECLINED = -4;

/** Thrown only when the recipient's hash is on the register used for the proof. */
export class RegisterMatchError extends Error {
  constructor() {
    super('Recipient address matched the demo sanctions register.');
    this.name = 'RegisterMatchError';
  }
}

export interface PaymentFailure {
  registerMatch: boolean;
  message: string;
}

/** Explains why a recipient can't be used, or returns null if it can. */
export async function checkRecipient(address: string): Promise<string | null> {
  if (address === DEMO_SANCTIONED_RECIPIENT) return null;
  const { StrKey } = await import('@stellar/stellar-sdk');
  if (StrKey.isValidEd25519PublicKey(address)) return null;
  return 'This is not a valid Stellar address. It should start with G and have 56 characters.';
}

/** The error to throw when Varial returns no signature. */
export function signatureError(error?: { code?: number; message?: string }): Error {
  if (error?.code === VARIAL_DECLINED) return new Error('You rejected the request in Varial');
  return new Error(error?.message || 'Varial did not return a signature.');
}

/** The transaction was submitted, so a timeout does not mean it failed. */
export function confirmationTimeoutError(txHash: string): Error {
  return new Error(
    `Stellar did not confirm the transaction in time. It may still go through, so check it before you try again: ${txHash}`
  );
}

/** Turns anything thrown while paying into what the failure screen shows. */
export function describeFailure(err: unknown): PaymentFailure {
  const raw =
    typeof err === 'string' ? err : (err as { message?: unknown } | null | undefined)?.message;
  // Soroban errors carry a long event log after the error itself.
  const message = typeof raw === 'string' ? raw.split(/\n\s*Event log/)[0].trim() : '';
  return {
    registerMatch: err instanceof RegisterMatchError,
    message: message || 'Unknown error.',
  };
}
