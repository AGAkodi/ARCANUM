export interface TreasurySnapshot {
  assetsVerified: boolean;
  liabilitiesVerified: boolean;
  solvencyStatus: 'Solvent' | 'Unverified';
  lastSolvencyAudit: string;
  totalAssetsRedacted: string;
  totalLiabilitiesRedacted: string;
  proofHash: string;
  stellarLedgerIndex: number;
}

export interface VolumeLog {
  date: string;
  paymentCount: number;
}
