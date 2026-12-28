import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The app loads these on demand. Loading them up front keeps that time out of
// the first test, which could otherwise time out on a busy machine.
import '@stellar/stellar-sdk';
import './zkProver';

import { ComplianceFailureResult } from '../components/ComplianceFailureResult';
import { stellarZkService } from '../services/stellarZkService';
import {
  DEMO_CLEAR_RECIPIENT,
  DEMO_SANCTIONED_RECIPIENT,
  checkRecipient,
  describeFailure,
} from './sendPayment';

/**
 * These run the real payment service. Only what can't run under Node is
 * replaced: the prover (bb.js), the Stellar RPC server and the Varial extension.
 */
const { generateProof, prepareTransaction, signTransaction } = vi.hoisted(() => ({
  generateProof: vi.fn(),
  prepareTransaction: vi.fn(),
  signTransaction: vi.fn(),
}));

vi.mock('./zkProver', async (original) => ({
  ...(await original<typeof import('./zkProver')>()),
  generateProof,
}));

vi.mock('@stellar/varial-sdk', () => ({ signTransaction }));

vi.mock('@stellar/stellar-sdk', async (original) => {
  const sdk = await original<typeof import('@stellar/stellar-sdk')>();
  class Server {
    getAccount = async (id: string) => new sdk.Account(id, '1');
    prepareTransaction = prepareTransaction;
    simulateTransaction = async () => {
      throw new Error('no pool balance in this test');
    };
  }
  return { ...sdk, rpc: { ...sdk.rpc, Server } };
});

const SENDER = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

beforeEach(() => {
  generateProof.mockResolvedValue({
    proof: new Uint8Array(4),
    publicInputs: ['0x01'],
    proofHex: '0x00000000',
    vkHash: '0x00',
  });
  prepareTransaction.mockImplementation(async (tx: unknown) => tx);
  vi.stubGlobal('fetch', async () =>
    Response.json({ balances: [{ asset_type: 'native', balance: '100.0000000' }] })
  );
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

/** Sends a payment that must fail, and returns the failure and the screen text. */
async function failedPayment(recipient: string, amount = 1) {
  const error = await stellarZkService
    .submitConfidentialPayment(recipient, amount, '', 'XLM', () => {}, {
      walletAddress: SENDER,
      network: 'testnet',
    })
    .then(
      () => {
        throw new Error('the payment should have failed');
      },
      (err: unknown) => err
    );
  const failure = describeFailure(error);
  const html = renderToStaticMarkup(
    createElement(ComplianceFailureResult, {
      failure,
      recipient,
      amount,
      currency: 'XLM',
      onTryAgain: () => {},
      onReviewCompliance: () => {},
    })
  );
  return { failure, screen: html.replace(/<[^>]+>/g, ' ') };
}

describe('payment failure screen', () => {
  it('says the compliance check failed when the recipient is on the register', async () => {
    generateProof.mockRejectedValue(new Error('Cannot satisfy constraint'));
    const { failure, screen } = await failedPayment(DEMO_SANCTIONED_RECIPIENT);

    expect(failure.registerMatch).toBe(true);
    expect(screen).toContain('Compliance Check Failed');
    expect(screen).toContain('matched the demo sanctions register');
    expect(screen).not.toContain('Payment Not Sent');
    expect(signTransaction).not.toHaveBeenCalled();
  });

  it('says so when the user rejects the signature', async () => {
    signTransaction.mockResolvedValue({
      signedTxXdr: '',
      signerAddress: '',
      error: { code: -4, message: 'The user rejected this request.' },
    });
    const { failure, screen } = await failedPayment(DEMO_CLEAR_RECIPIENT);

    expect(failure).toEqual({
      registerMatch: false,
      message: 'You rejected the request in Varial',
    });
    expect(screen).toContain('Payment Not Sent');
    expect(screen).toContain('You rejected the request in Varial');
    expect(screen).not.toContain('Compliance');
  });

  it('shows any other Varial error as it is', async () => {
    const message = 'The wallet is locked. Unlock Varial and try again.';
    signTransaction.mockResolvedValue({ signedTxXdr: '', error: { code: -1, message } });
    const { screen } = await failedPayment(DEMO_CLEAR_RECIPIENT);

    expect(screen).toContain('Payment Not Sent');
    expect(screen).toContain(message);
    expect(screen).not.toContain('You rejected');
  });

  it('shows the contract error without its event log', async () => {
    prepareTransaction.mockRejectedValue(
      new Error('HostError: Error(Contract, #4)\n\nEvent log (newest first):\n   0: [Diagnostic Event]')
    );
    const { failure, screen } = await failedPayment(DEMO_CLEAR_RECIPIENT);

    expect(failure).toEqual({ registerMatch: false, message: 'HostError: Error(Contract, #4)' });
    expect(screen).toContain('Payment Not Sent');
    expect(screen).not.toContain('Compliance');
  });

  it('does not blame the register when the prover itself breaks', async () => {
    generateProof.mockRejectedValue(new Error('Failed to load the prover'));
    const { failure, screen } = await failedPayment(DEMO_CLEAR_RECIPIENT);

    expect(failure).toEqual({ registerMatch: false, message: 'Failed to load the prover' });
    expect(screen).toContain('Payment Not Sent');
  });

  it('says when the amount is more than the balance', async () => {
    generateProof
      .mockResolvedValueOnce({ proof: new Uint8Array(4), publicInputs: ['0x01'] })
      .mockRejectedValueOnce(new Error('Cannot satisfy constraint'));
    const { failure } = await failedPayment(DEMO_CLEAR_RECIPIENT, 101);

    expect(failure).toEqual({
      registerMatch: false,
      message: 'The amount is more than your available balance.',
    });
  });
});

describe('checkRecipient', () => {
  it('accepts real addresses and the demo register address', async () => {
    expect(await checkRecipient(SENDER)).toBeNull();
    expect(await checkRecipient(DEMO_CLEAR_RECIPIENT)).toBeNull();
    expect(await checkRecipient(DEMO_SANCTIONED_RECIPIENT)).toBeNull();
  });

  it.each([
    ['the old preset, which is too short', 'GB7Y4ZK9XZOPQLW12456ASDFGHJKLQWERT123456'],
    ['one wrong character', DEMO_CLEAR_RECIPIENT.replace(/L$/, 'M')],
    ['a contract address', 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC'],
    ['something close to the demo register address', `${DEMO_SANCTIONED_RECIPIENT}1`],
    ['empty text', ''],
  ])('rejects %s', async (_name, address) => {
    expect(await checkRecipient(address)).toContain('not a valid Stellar address');
  });
});
