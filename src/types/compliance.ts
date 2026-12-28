export interface ComplianceProof {
  id: string;
  timestamp: string;
  proofType: 'Sanctions Check' | 'AML Flow Review' | 'Assets & Liabilities Matching' | 'Sanctions';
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
