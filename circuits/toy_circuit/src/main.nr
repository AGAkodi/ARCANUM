fn main(age: u64, min_age: pub u64) {
    assert(age >= min_age);
}

#[test]
fn test_over_age_passes() {
    main(2, 1); // age 2 >= min_age 1
}

#[test(should_fail)]
fn test_under_age_fails() {
    main(1, 2); // age 1 < min_age 2
}
