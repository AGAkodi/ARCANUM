import { describe, expect, it } from 'vitest';
import { parseSavedPayments, parseSavedViewers } from './savedRecords';

const HASH = 'ab'.repeat(32);
const sample = { id: 'tx_90823412', stellarTxHash: 'st_tx_0x9d4b...c8e1' };
const blockedSample = { id: 'tx_90823415', stellarTxHash: 'N/A - Transaction blocked' };
const real = { id: 'tx_abababab', stellarTxHash: HASH, amount: 5, memo: 'Invoice 7' };

describe('parseSavedPayments', () => {
  it('drops old sample rows and keeps real payments unchanged and in order', () => {
    const other = { ...real, id: 'tx_cdcdcdcd', stellarTxHash: 'cd'.repeat(32) };
    const raw = JSON.stringify([real, sample, other, blockedSample]);
    expect(parseSavedPayments(raw)).toEqual([real, other]);
  });

  it('keeps a real payment even if its id matches a sample id', () => {
    const clash = { ...real, id: 'tx_90823412' };
    expect(parseSavedPayments(JSON.stringify([clash]))).toEqual([clash]);
  });

  it('returns an empty list when nothing is saved', () => {
    expect(parseSavedPayments(null)).toEqual([]);
  });

  it('reports unreadable data as null so it is not overwritten', () => {
    expect(parseSavedPayments('{not json')).toBeNull();
    expect(parseSavedPayments('{"a":1}')).toBeNull();
  });
});

describe('parseSavedViewers', () => {
  it('drops old sample viewers and keeps the rest', () => {
    const mine = { id: 'auditor_1798000000000', name: 'My auditor' };
    expect(parseSavedViewers(JSON.stringify([{ id: 'auditor_01' }, mine]))).toEqual([mine]);
  });
});
