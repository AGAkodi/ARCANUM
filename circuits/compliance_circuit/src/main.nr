// Compliance / sanctions check.
//
// Proves two things at once:
//   1. the recipient is not on the sanctions list, and
//   2. the list used was the real one, not one the sender made up.
//
// Point 2 is what makes point 1 worth anything. The list is a private input, so
// a sender can feed in whatever they like; the circuit therefore also returns a
// Pedersen commitment over the list, as a public input. The calling contract
// holds the compliance authority's commitment, pinned at deploy time, and
// rejects any proof whose commitment does not match it. Supply a doctored list
// and the commitment changes, so the proof is refused before it is even
// verified.
//
// `recipient_hash` is public so the contract can bind this proof to the
// recipient it is actually paying. Without it, one proof for a clean recipient
// replays against any other recipient. It leaks nothing new: the recipient is
// already a public argument of the contract call.
//
// Scope, stated honestly: this anchors a FIXED-SIZE list of 10 entries, which
// suits a demo register. A real OFAC list has thousands of entries and cannot
// be fed through the circuit whole. That needs non-membership against a sorted
// Merkle tree or a sparse Merkle tree, where the prover supplies only a short
// path. Note that a plain Merkle root does NOT give non-membership: proving
// "my computed root differs from the real root" is satisfied by any garbage
// path, so a sanctioned recipient would pass. Membership is what Merkle proves;
// non-membership needs the sorted-neighbour or sparse construction.
//
// Public inputs, in order: recipient_hash, then the returned commitment.
use std::hash::pedersen_hash;

global LIST_SIZE: u32 = 10;

fn main(recipient_hash: pub Field, sanctions_list: [Field; LIST_SIZE]) -> pub Field {
    for i in 0..LIST_SIZE {
        assert(recipient_hash != sanctions_list[i]);
    }
    pedersen_hash(sanctions_list)
}

#[test]
fn test_clean_recipient_passes() {
    let list = [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010];
    let _ = main(42, list);
}

#[test(should_fail)]
fn test_sanctioned_recipient_fails() {
    let list = [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010];
    let _ = main(1005, list);
}

#[test(should_fail)]
fn test_match_on_last_entry_fails() {
    // Guards the loop bound: a hit on the final slot must still be caught.
    let list = [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010];
    let _ = main(1010, list);
}

#[test]
fn test_commitment_changes_when_list_is_doctored() {
    // The whole point of the commitment. Dropping the sanctioned entry lets the
    // non-membership assertions pass, but yields a different commitment, which
    // the contract rejects against its pinned value.
    let real = [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010];
    let doctored = [1001, 1002, 1003, 1004, 9999, 1006, 1007, 1008, 1009, 1010];

    let honest = main(42, real);
    let cheat = main(1005, doctored); // 1005 removed, so the asserts pass
    assert(honest != cheat);
}
