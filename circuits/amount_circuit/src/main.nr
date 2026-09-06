// Amount range proof.
//
// Proves the payment amount is at least min_amount and does not exceed the
// sender's balance. The balance stays private; that is the value worth hiding.
//
// `amount` is a PUBLIC input so the calling contract can bind this proof to the
// amount it is actually transferring. Left private, one proof could be replayed
// against any other amount, so "the amount is within balance" would be a claim
// about some amount, not about this payment.
//
// The amount is already a public contract argument to `verify_payment` and
// `shielded_transfer`, so publishing it here reveals nothing further.
fn main(amount: pub u64, balance: u64, min_amount: pub u64) {
    assert(amount >= min_amount);
    assert(amount <= balance);
}

#[test]
fn test_valid_amount_passes() {
    main(5000, 10000, 1);
}

#[test(should_fail)]
fn test_amount_exceeding_balance_fails() {
    main(15000, 10000, 1);
}

#[test(should_fail)]
fn test_zero_amount_fails() {
    main(0, 10000, 1);
}

#[test]
fn test_amount_equal_to_balance_passes() {
    // The bound is <=, so spending the whole balance is legal.
    main(10000, 10000, 1);
}
