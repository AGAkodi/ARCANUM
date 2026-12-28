export interface PaymentTransaction {
  id: string;
  timestamp: string;
  type: 'Sent' | 'Received';
  counterparty: string;
  counterpartyMasked: string;
  amount: number;
  amountMasked: string;
  currency: string;
  complianceStatus: 'Compliant' | 'Pending' | 'Failed';
  proofVerified: boolean;
  zkProofHash: string;
  stellarTxHash: string;
  isPrivate: boolean;
  /** True when settled through the shielded pool (no token transfer; details still public). */
  viaShieldedPool?: boolean;
  memo: string;
  withinLimit?: boolean;
  multiSigApproved?: boolean;
  withinBusinessHours?: boolean;
}
