export interface ComplianceProof {
  id: string;
  timestamp: string;
  proofType: 'Sanctions Check' | 'KYC Verification' | 'AML Flow Review' | 'Assets & Liabilities Matching' | 'KYC' | 'Sanctions' | 'KYC + Sanctions';
  associatedEntity: string;
  status: 'Passed' | 'Pending' | 'Failed';
  verificationHash: string;
  policyDetails: string;
  txHash?: string;
}

export interface SelectiveDisclosureViewer {
  id: string;
  name: string;
  role: string;
  organization: string;
  accessGranted: boolean;
  lastAccessed: string;
}
