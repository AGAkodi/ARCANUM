import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { hashToField, publicInputsToBytes } from './zkProver';

/**
 * These tests cover the byte-level seam between the browser prover and the
 * Soroban contracts. Nothing here proves or verifies: `generateProof` needs
 * bb.js, which is served to the browser from /bb/index.js and does not load
 * under Node, so a test calling it would never run. What it *can* cover is the
 * part that breaks quietly.
 *
 * Both functions below are reproduced independently on the contract side:
 *
 *   publicInputsToBytes  <->  the 32-byte-per-field layout `expect_field_at`
 *                             indexes into
 *   hashToField          <->  `recipient_field()` in both contracts
 *
 * A mismatch in either does not throw anywhere. The proof still verifies, the
 * contract simply rejects every legitimate payment with RecipientMismatch, and
 * the cause looks like a wallet or network fault. That is the failure these
 * tests exist to catch, and it is why they compare against the checked-in
 * artifacts rather than against hardcoded expectations: the fixtures are
 * written by bb itself, so a bb or nargo bump that changes the encoding fails
 * here instead of in production.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');

const artifact = (circuit: string, file: string) =>
  resolve(ROOT, 'circuits', circuit, 'target', file);

/** The hex field strings bb emits alongside the packed public inputs. */
const fieldsOf = (circuit: string): string[] =>
  JSON.parse(readFileSync(artifact(circuit, 'public_inputs_fields.json'), 'utf8'));

/** The packed bytes bb emits, which is exactly what the contract receives. */
const packedOf = (circuit: string): Uint8Array =>
  new Uint8Array(readFileSync(artifact(circuit, 'public_inputs')));

/** The recipient the checked-in compliance proof is bound to. */
const BOUND_RECIPIENT = 'CB4ATHQC2I27L2LI7CGZGAHRJB26TBPSV4VMWCXKMZDNG63KNFBL6ORR';

/** The one entry in the demo sanctions register (see stellarZkService). */
const SANCTIONED_ADDRESS = 'GBOFAC_SANCTIONED_ADDRESS_TEST_1234567890';

describe('publicInputsToBytes', () => {
  // The core conformance check. bb wrote both files from the same proof, so if
  // our packing agrees with bb's on every field of both circuits, it agrees
  // with what the contract will index into.
  it.each(['compliance_circuit', 'amount_circuit'])(
    'reproduces the packed public inputs bb wrote for %s',
    (circuit) => {
      expect(publicInputsToBytes(fieldsOf(circuit))).toEqual(packedOf(circuit));
    }
  );

  it('emits exactly 32 bytes per field', () => {
    expect(publicInputsToBytes(fieldsOf('compliance_circuit'))).toHaveLength(2 * 32);
    expect(publicInputsToBytes(fieldsOf('amount_circuit'))).toHaveLength(2 * 32);
    expect(publicInputsToBytes([])).toHaveLength(0);
  });

  it('left-pads short values into the low end of the field', () => {
    // A u64 amount occupies the last 8 bytes; everything above must be zero, or
    // the contract's amount_field() comparison fails.
    const packed = publicInputsToBytes(['0x3d090']);
    expect(packed).toHaveLength(32);
    expect(Array.from(packed.slice(0, 29))).toEqual(Array(29).fill(0));
    expect(Array.from(packed.slice(29))).toEqual([0x03, 0xd0, 0x90]);
  });

  it('treats the 0x prefix as optional', () => {
    expect(publicInputsToBytes(['0x2a'])).toEqual(publicInputsToBytes(['2a']));
  });

  it('keeps field order, because the contract indexes by slot', () => {
    // Slot 0 is the recipient hash and slot 1 the sanctions commitment. Swapping
    // them would still verify against the proof but fail both contract checks.
    const [first, second] = fieldsOf('compliance_circuit');
    const forward = publicInputsToBytes([first, second]);
    const reversed = publicInputsToBytes([second, first]);
    expect(forward.slice(0, 32)).toEqual(reversed.slice(32));
    expect(forward).not.toEqual(reversed);
  });
});

describe('hashToField', () => {
  it('reproduces the recipient hash pinned in the compliance proof', async () => {
    // This is the cross-language check. The contract derives the same value with
    // sha256(Address::to_string()) truncated to 31 bytes; the circuit was proven
    // over it. If this drifts, every real payment is rejected on-chain.
    const packed = publicInputsToBytes([await hashToField(BOUND_RECIPIENT)]);
    expect(packed).toEqual(packedOf('compliance_circuit').slice(0, 32));
  });

  it('truncates to 31 bytes so the value stays under the BN254 modulus', async () => {
    const hex = await hashToField(BOUND_RECIPIENT);
    expect(hex).toMatch(/^0x[0-9a-f]{62}$/);

    // Truncation is what forces the leading zero byte the contract writes when
    // it rebuilds the field element.
    expect(publicInputsToBytes([hex])[0]).toBe(0);
  });

  it('hashes the sanctioned address to the value in the register', async () => {
    // The register the pinned sanctions root commits to starts with this entry;
    // change the address and the root has to be regenerated and redeployed.
    const hex = await hashToField(SANCTIONED_ADDRESS);
    expect(BigInt(hex)).toBe(
      51718594580391730573968156418756440012558914976984250947535960618869348898n
    );
  });

  it('is deterministic and distinguishes addresses', async () => {
    const [a, b, again] = await Promise.all([
      hashToField(BOUND_RECIPIENT),
      hashToField(SANCTIONED_ADDRESS),
      hashToField(BOUND_RECIPIENT),
    ]);
    expect(a).toBe(again);
    expect(a).not.toBe(b);
  });

  it('does not normalise its input', async () => {
    // Documenting a real sharp edge rather than asserting it is fine: the
    // contract hashes Address::to_string(), which is always the canonical
    // strkey. Anything that reaches hashToField with different bytes -- padding
    // from a paste, a lowercased address -- produces a different field element
    // and the payment is rejected with RecipientMismatch. Trim at the input.
    const clean = await hashToField(BOUND_RECIPIENT);
    expect(await hashToField(` ${BOUND_RECIPIENT}`)).not.toBe(clean);
    expect(await hashToField(BOUND_RECIPIENT.toLowerCase())).not.toBe(clean);
  });
});
