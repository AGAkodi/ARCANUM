'use client';

import React from 'react';
import type { PaymentTransaction } from '../types/payments';

interface PolicyComplianceTableProps {
  payments: PaymentTransaction[];
}

export const PolicyComplianceTable: React.FC<PolicyComplianceTableProps> = ({ payments }) => {
  return (
    <div className="table-container" style={{ width: '100%', marginBottom: '2rem' }}>
      
      <div className="table-header-bar">
        <h3 className="table-title">Transaction Policy Compliance</h3>
        <span style={{ fontSize: '0.75rem', color: 'var(--color-text-secondary)' }}>
          Active institutional rules checked pre-flight
        </span>
      </div>

      <div style={{ overflowX: 'auto' }}>
        <table className="custom-table">
          <thead>
            <tr>
              <th>Transaction ID</th>
              <th>Spending Limit Policy</th>
              <th>Multi-Signature Rule</th>
              <th>Business Hours Window</th>
              <th style={{ textAlign: 'right' }}>Overall Assessment</th>
            </tr>
          </thead>
          <tbody>
            {payments.length === 0 && (
              <tr>
                <td colSpan={5} style={{ textAlign: 'center', color: 'var(--color-text-muted)', padding: '2rem' }}>
                  No payments yet
                </td>
              </tr>
            )}
            {payments.map((p) => {
              // No code sets these rule results for real payments, so an unset
              // value means the rule was not checked, not that it failed.
              const rules = [p.withinLimit, p.multiSigApproved, p.withinBusinessHours];
              const isChecked = rules.every((r) => r !== undefined);
              const isOverallCompliant = p.complianceStatus === 'Compliant' && rules.every(Boolean);

              return (
                <tr key={p.id}>
                  {/* Transaction ID */}
                  <td style={{ fontFamily: 'var(--font-mono)', fontSize: '0.8rem' }}>
                    {p.id}
                  </td>

                  {/* Spending Limit Check */}
                  <td>
                    <span 
                      className={`badge-status ${p.withinLimit === undefined ? 'pending' : p.withinLimit ? 'compliant' : 'failed'}`}
                      style={{ fontSize: '0.65rem', padding: '3px 8px' }}
                    >
                      {p.withinLimit === undefined ? 'Not Checked' : p.withinLimit ? 'Within Limit' : 'Limit Exceeded'}
                    </span>
                  </td>

                  {/* Multi-Signature Status */}
                  <td>
                    <span 
                      className={`badge-status ${p.multiSigApproved === undefined ? 'pending' : p.multiSigApproved ? 'compliant' : 'pending'}`}
                      style={{ fontSize: '0.65rem', padding: '3px 8px' }}
                    >
                      {p.multiSigApproved === undefined ? 'Not Checked' : p.multiSigApproved ? 'Multi-sig Approved' : 'Pending Approval'}
                    </span>
                  </td>

                  {/* Business Hours Check */}
                  <td>
                    <span 
                      className={`badge-status ${p.withinBusinessHours === undefined ? 'pending' : p.withinBusinessHours ? 'compliant' : 'failed'}`}
                      style={{ fontSize: '0.65rem', padding: '3px 8px' }}
                    >
                      {p.withinBusinessHours === undefined ? 'Not Checked' : p.withinBusinessHours ? 'Within Hours' : 'After Hours'}
                    </span>
                  </td>

                  {/* Overall Compliance Evaluation */}
                  <td style={{ textAlign: 'right' }}>
                    <span 
                      className={`badge-status ${!isChecked ? 'pending' : isOverallCompliant ? 'compliant' : 'failed'}`}
                      style={{ 
                        display: 'inline-flex',
                        fontSize: '0.7rem', 
                        padding: '4px 10px',
                        textTransform: 'uppercase',
                        letterSpacing: '0.05em'
                      }}
                    >
                      {!isChecked ? 'Not Checked' : isOverallCompliant ? 'Compliant' : 'Review Required'}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

    </div>
  );
};
export default PolicyComplianceTable;