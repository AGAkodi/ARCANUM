import type { PaymentTransaction } from '../types/payments';
import type { SelectiveDisclosureViewer } from '../types/compliance';
import { isRealTxHash } from './useHorizon';

/**
 * Earlier versions seeded every wallet with sample rows and saved them to
 * localStorage next to the user's real payments. These ids identify those rows
 * so they can be left out on load.
 */
const SAMPLE_PAYMENT_IDS = new Set([
  'tx_90823412',
  'tx_90823413',
  'tx_90823414',
  'tx_90823415',
  'tx_90823416',
]);
const SAMPLE_VIEWER_IDS = new Set(['auditor_01', 'auditor_02', 'auditor_03', 'auditor_04']);

/** Real ids are cut from the tx hash, so one could match. A real hash always wins. */
const isSamplePayment = (p: PaymentTransaction) =>
  SAMPLE_PAYMENT_IDS.has(p.id) && !isRealTxHash(p.stellarTxHash);

/** Parses a saved list. Null means the data is there but can't be read. */
function parseList<T>(raw: string | null): T[] | null {
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : null;
  } catch {
    return null;
  }
}

export function parseSavedPayments(raw: string | null): PaymentTransaction[] | null {
  return parseList<PaymentTransaction>(raw)?.filter((p) => !isSamplePayment(p)) ?? null;
}

export function parseSavedViewers(raw: string | null): SelectiveDisclosureViewer[] | null {
  return (
    parseList<SelectiveDisclosureViewer>(raw)?.filter((v) => !SAMPLE_VIEWER_IDS.has(v.id)) ?? null
  );
}
