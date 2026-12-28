// SPIKE, not production code. No contract uses this circuit yet.
//
// Question it answers: can ARCANUM prove that a private payment in Nethermind's
// Stellar Private Payments (SPP) pool went to a screened recipient, without
// revealing the recipient or the amount?
//
// SPP publishes one commitment per note:
//   commitment = Poseidon2(amount, recipient_key, blinding, domain = 1)
// The payer knows all three values, so the payer can open the commitment here.
// The circuit then shows the same recipient_key is in a screening provider's
// tree and that the screening has not expired.
//
// Public inputs, in order: commitment, screening_root, today.
use std::hash::poseidon2_permutation;

global DEPTH: u32 = 16; // up to 65,536 screened recipients
global DOM_NOTE: Field = 1; // must match SPP's leaf commitment domain
global DOM_SCREENING: Field = 1001; // ARCANUM leaf
global DOM_NODE: Field = 1002; // ARCANUM tree node

fn h3(a: Field, b: Field, c: Field, domain: Field) -> Field {
    poseidon2_permutation([a, b, c, domain], 4)[0]
}

fn screening_leaf(recipient_key: Field, valid_until: u32) -> Field {
    h3(recipient_key, valid_until as Field, 0, DOM_SCREENING)
}

fn root_from(leaf: Field, path: [Field; DEPTH], is_right: [bool; DEPTH]) -> Field {
    let mut node = leaf;
    for i in 0..DEPTH {
        node = if is_right[i] {
            h3(path[i], node, 0, DOM_NODE)
        } else {
            h3(node, path[i], 0, DOM_NODE)
        };
    }
    node
}

fn main(
    commitment: pub Field,
    screening_root: pub Field,
    today: pub u32, // days since 1970-01-01, set by the contract from ledger time
    amount: Field,
    recipient_key: Field,
    blinding: Field,
    valid_until: u32,
    path: [Field; DEPTH],
    is_right: [bool; DEPTH],
) {
    assert(h3(amount, recipient_key, blinding, DOM_NOTE) == commitment);
    assert(today <= valid_until);
    assert(root_from(screening_leaf(recipient_key, valid_until), path, is_right) == screening_root);
}

#[test]
fn test_note_hash_matches_spp() {
    // Value computed with taceo-poseidon2 0.3, the crate SPP's SDK uses.
    assert(
        h3(1, 2, 3, DOM_NOTE)
            == 0x2be723f1a7f7296521be33989fdd2429b17c21e3e29b0b6afd838ed7606927c5,
    );
}

#[test]
fn test_screened_recipient_passes() {
    let path = [7; DEPTH];
    let side = [false; DEPTH];
    let root = root_from(screening_leaf(42, 20900), path, side);
    main(h3(500, 42, 99, DOM_NOTE), root, 20815, 500, 42, 99, 20900, path, side);
}

#[test(should_fail)]
fn test_unscreened_recipient_fails() {
    let path = [7; DEPTH];
    let side = [false; DEPTH];
    let root = root_from(screening_leaf(42, 20900), path, side);
    main(h3(500, 43, 99, DOM_NOTE), root, 20815, 500, 43, 99, 20900, path, side);
}

#[test(should_fail)]
fn test_expired_screening_fails() {
    let path = [7; DEPTH];
    let side = [false; DEPTH];
    let root = root_from(screening_leaf(42, 20800), path, side);
    main(h3(500, 42, 99, DOM_NOTE), root, 20815, 500, 42, 99, 20800, path, side);
}

#[test(should_fail)]
fn test_swapped_recipient_fails() {
    // Payment goes to 43, but the payer claims it went to screened key 42.
    let path = [7; DEPTH];
    let side = [false; DEPTH];
    let root = root_from(screening_leaf(42, 20900), path, side);
    main(h3(500, 43, 99, DOM_NOTE), root, 20815, 500, 42, 99, 20900, path, side);
}
