// Compliance / sanctions check.
//
// Proves the recipient is NOT on the sanctions list. The list itself is public
// (its hashes are published by the compliance authority).
//
// `recipient_hash` is a PUBLIC input so the calling contract can bind this
// proof to the recipient it is actually paying. Without that, a proof produced
// once for a clean recipient could be replayed against any other recipient and
// still verify, which makes the compliance check decorative.
//
// This does not leak anything new: both `verify_payment` and `shielded_transfer`
// already take the recipient as a public contract argument, so it is on the wire
// either way. What stays private is the mapping the authority holds: the list
// is hashes, not addresses.
global LIST_SIZE: u32 = 10;

fn main(recipient_hash: pub Field, sanctions_list: pub [Field; LIST_SIZE]) {
    for i in 0..LIST_SIZE {
        assert(recipient_hash != sanctions_list[i]);
    }
}

#[test]
fn test_clean_recipient_passes() {
    let list = [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010];
    main(42, list);
}

#[test(should_fail)]
fn test_sanctioned_recipient_fails() {
    let list = [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010];
    main(1005, list);
}

#[test(should_fail)]
fn test_match_on_last_entry_fails() {
    // Guards the loop bound: a hit on the final slot must still be caught.
    let list = [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010];
    main(1010, list);
}
