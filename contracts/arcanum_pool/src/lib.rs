#![no_std]
//! ΛRCΛNUM shielded pool.
//!
//! Closes the last privacy gap in the payment flow. The verifier contract proves
//! amounts in zero-knowledge, but its `token::transfer` still writes sender,
//! recipient, and amount to the public ledger as a SEP-41 event. This pool routes
//! value through a single shared contract instead:
//!
//! - `deposit`  moves XLM into the pool (visible, one-time) and credits an
//!   internal balance.
//! - `shielded_transfer` moves value between internal balances after verifying the
//!   same compliance + amount ZK proofs. It performs NO token transfer, so no
//!   wallet-to-wallet SEP-41 event with an amount ever reaches the public ledger —
//!   only a proof-hash event is emitted.
//! - `withdraw` releases value from an internal balance back to a wallet, decoupled
//!   in time and counterparty from the internal transfer that funded it.
//!
//! Privacy model (honest scope): internal balances are stored as plaintext `i128`
//! in contract storage and the transfer `amount` is a call argument, so this hides
//! amounts at the *ledger-event* level, not from someone reading contract state.
//! Full amount-hiding (commitments + nullifiers) is future work; this delivers the
//! reviewer-requested property that no direct transfer with an amount appears
//! on-chain, with every internal move gated by a real on-chain proof verification.
//!
//! The two circuit VKs and the pool token are immutable: set once at deploy time
//! via the constructor, with no admin or upgrade path.
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, token, Address, Bytes,
    BytesN, Env, Symbol,
};
use ultrahonk_soroban_verifier::{UltraHonkVerifier, VkLoadError, PROOF_BYTES};

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    /// Compliance circuit verification key.
    VkCompliance,
    /// Amount-range circuit verification key.
    VkAmount,
    /// The single token this pool custodies (a Stellar Asset Contract address).
    Token,
    /// Per-address internal shielded balance.
    Balance(Address),
    /// Commitment to the compliance authority's sanctions list. Pinned at
    /// deploy time alongside the VKs and immutable for the same reason.
    SanctionsRoot,
}

#[contracterror]
#[repr(u32)]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum Error {
    /// Constructor has already run; token and VKs are immutable.
    AlreadyInitialized = 1,
    /// A VK byte slice is malformed or has the wrong length.
    VkInvalid = 2,
    /// No VK stored for the requested circuit.
    VkNotSet = 3,
    /// Proof byte slice does not match the expected exact length.
    ProofParseError = 4,
    /// Cryptographic verification of the compliance proof failed.
    ComplianceProofInvalid = 5,
    /// Cryptographic verification of the amount proof failed.
    AmountProofInvalid = 6,
    /// Amount must be strictly positive.
    InvalidAmount = 7,
    /// Internal balance is too low for the requested debit.
    InsufficientBalance = 8,
    /// Pool token was never configured (constructor did not run).
    TokenNotSet = 9,
    /// Public inputs blob is shorter than the field element it must contain.
    PublicInputsMalformed = 10,
    /// The compliance proof was produced for a different recipient.
    RecipientMismatch = 11,
    /// The amount proof was produced for a different amount.
    AmountMismatch = 12,
    /// Amount will not fit the circuit's u64.
    AmountOutOfRange = 13,
    /// Constructor never stored a sanctions commitment.
    SanctionsRootNotSet = 14,
    /// The compliance proof was built against a different sanctions list.
    SanctionsRootMismatch = 15,
}

const EVT: Symbol = symbol_short!("arcpool");

#[contract]
pub struct ArcanumPool;

impl ArcanumPool {
    fn store_vk(env: &Env, key: DataKey, vk_bytes: &Bytes) -> Result<(), Error> {
        UltraHonkVerifier::new(env, vk_bytes).map_err(|e| match e {
            VkLoadError::WrongLength | VkLoadError::InvalidParameters => Error::VkInvalid,
        })?;
        env.storage().instance().set(&key, vk_bytes);
        Ok(())
    }

    fn verify_with(
        env: &Env,
        key: DataKey,
        public_inputs: &Bytes,
        proof: &Bytes,
        failure: Error,
    ) -> Result<(), Error> {
        if proof.len() as usize != PROOF_BYTES {
            return Err(Error::ProofParseError);
        }
        let vk_bytes: Bytes = env.storage().instance().get(&key).ok_or(Error::VkNotSet)?;
        let verifier = UltraHonkVerifier::new(env, &vk_bytes).map_err(|_| Error::VkInvalid)?;
        verifier.verify(env, proof, public_inputs).map_err(|_| failure)
    }

    /// The field element the prover puts at public-input slot 0 of the
    /// compliance proof, for a given recipient.
    ///
    /// Must reproduce `hashToField` in `src/lib/zkProver.ts` byte for byte:
    /// SHA-256 over the recipient's strkey, truncated to 31 bytes so the value
    /// stays below the BN254 modulus, left-padded into a 32-byte field element.
    fn recipient_field(env: &Env, recipient: &Address) -> [u8; 32] {
        let strkey: Bytes = recipient.to_string().to_bytes();
        let digest = env.crypto().sha256(&strkey).to_array();
        let mut field = [0u8; 32];
        field[1..32].copy_from_slice(&digest[..31]);
        field
    }

    /// Compare one 32-byte field element of a public-inputs blob against an
    /// expected value. `slot` is the field index, not a byte offset.
    fn expect_field_at(
        inputs: &Bytes,
        slot: u32,
        expected: &[u8; 32],
        on_mismatch: Error,
    ) -> Result<(), Error> {
        let start = slot * 32;
        if inputs.len() < start + 32 {
            return Err(Error::PublicInputsMalformed);
        }
        for i in 0..32u32 {
            if inputs.get(start + i).unwrap_or(0) != expected[i as usize] {
                return Err(on_mismatch);
            }
        }
        Ok(())
    }

    /// Slot 0 of the amount proof. The circuit takes a `u64`, so it sits in the
    /// low 8 bytes of a big-endian 32-byte field element.
    fn amount_field(amount: i128) -> Result<[u8; 32], Error> {
        if amount < 0 || amount > u64::MAX as i128 {
            return Err(Error::AmountOutOfRange);
        }
        let mut field = [0u8; 32];
        field[24..32].copy_from_slice(&(amount as u64).to_be_bytes());
        Ok(field)
    }

    fn proof_hash(env: &Env, a: &Bytes, b: &Bytes) -> BytesN<32> {
        let mut all = Bytes::new(env);
        all.append(a);
        all.append(b);
        env.crypto().keccak256(&all).to_bytes()
    }

    fn balance_of(env: &Env, addr: &Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::Balance(addr.clone()))
            .unwrap_or(0)
    }

    fn set_balance(env: &Env, addr: &Address, amount: i128) {
        env.storage()
            .persistent()
            .set(&DataKey::Balance(addr.clone()), &amount);
    }

    fn pool_token(env: &Env) -> Result<Address, Error> {
        env.storage()
            .instance()
            .get(&DataKey::Token)
            .ok_or(Error::TokenNotSet)
    }
}

#[contractimpl]
impl ArcanumPool {
    /// Configure the pool token and the two circuit VKs once at deploy time.
    pub fn __constructor(
        env: Env,
        token: Address,
        vk_compliance: Bytes,
        vk_amount: Bytes,
        sanctions_root: BytesN<32>,
    ) -> Result<(), Error> {
        if env.storage().instance().has(&DataKey::Token) {
            return Err(Error::AlreadyInitialized);
        }
        env.storage().instance().set(&DataKey::Token, &token);
        Self::store_vk(&env, DataKey::VkCompliance, &vk_compliance)?;
        Self::store_vk(&env, DataKey::VkAmount, &vk_amount)?;
        env.storage()
            .instance()
            .set(&DataKey::SanctionsRoot, &sanctions_root);
        Ok(())
    }

    /// The pinned sanctions commitment, exposed so anyone can check it against
    /// the register the compliance authority publishes.
    pub fn sanctions_root(env: Env) -> Result<BytesN<32>, Error> {
        env.storage()
            .instance()
            .get(&DataKey::SanctionsRoot)
            .ok_or(Error::SanctionsRootNotSet)
    }

    /// Move `amount` of the pool token from `from` into the pool, crediting the
    /// caller's internal shielded balance. This step is intentionally visible on
    /// the public ledger — only the later `shielded_transfer` is private.
    pub fn deposit(env: Env, from: Address, amount: i128) -> Result<(), Error> {
        from.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let token = Self::pool_token(&env)?;
        token::Client::new(&env, &token).transfer(
            &from,
            &env.current_contract_address(),
            &amount,
        );

        let new_bal = Self::balance_of(&env, &from) + amount;
        Self::set_balance(&env, &from, new_bal);

        env.events()
            .publish((EVT, symbol_short!("deposit")), (from, amount));
        Ok(())
    }

    /// The private transfer. Verifies the compliance proof (recipient not
    /// sanctioned) and the amount-range proof on-chain, then moves `amount`
    /// between internal balances. No token transfer occurs, so nothing lands on
    /// the public ledger except a `("arcpool","transfer")` event carrying only the
    /// combined proof hash. Any proof failure or insufficient balance reverts the
    /// whole invocation, leaving both balances untouched.
    #[allow(clippy::too_many_arguments)]
    pub fn shielded_transfer(
        env: Env,
        sender: Address,
        recipient: Address,
        amount: i128,
        compliance_inputs: Bytes,
        compliance_proof: Bytes,
        amount_inputs: Bytes,
        amount_proof: Bytes,
    ) -> Result<BytesN<32>, Error> {
        sender.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }

        // Bind each proof to THIS transfer before trusting it. Verification
        // alone only shows the proof matches the public inputs handed in with
        // it, and the caller supplies both — so an unbound proof made once for a
        // clean recipient and a small amount replays against any other
        // recipient or amount. These two checks are what make the guarantees
        // per-transaction rather than per-proof.
        Self::expect_field_at(
            &compliance_inputs,
            0,
            &Self::recipient_field(&env, &recipient),
            Error::RecipientMismatch,
        )?;
        // Slot 1 is the circuit's commitment over the sanctions list it used.
        // The list is a private input, so without this a sender could omit
        // themselves from it and still produce a valid proof.
        let root: BytesN<32> = env
            .storage()
            .instance()
            .get(&DataKey::SanctionsRoot)
            .ok_or(Error::SanctionsRootNotSet)?;
        Self::expect_field_at(
            &compliance_inputs,
            1,
            &root.to_array(),
            Error::SanctionsRootMismatch,
        )?;
        Self::expect_field_at(
            &amount_inputs,
            0,
            &Self::amount_field(amount)?,
            Error::AmountMismatch,
        )?;

        Self::verify_with(
            &env,
            DataKey::VkCompliance,
            &compliance_inputs,
            &compliance_proof,
            Error::ComplianceProofInvalid,
        )?;
        Self::verify_with(
            &env,
            DataKey::VkAmount,
            &amount_inputs,
            &amount_proof,
            Error::AmountProofInvalid,
        )?;

        let sender_bal = Self::balance_of(&env, &sender);
        if sender_bal < amount {
            return Err(Error::InsufficientBalance);
        }
        Self::set_balance(&env, &sender, sender_bal - amount);
        let recipient_bal = Self::balance_of(&env, &recipient);
        Self::set_balance(&env, &recipient, recipient_bal + amount);

        let hash = Self::proof_hash(&env, &compliance_proof, &amount_proof);
        env.events()
            .publish((EVT, symbol_short!("transfer")), hash.clone());
        Ok(hash)
    }

    /// Release `amount` from the caller's internal balance to a wallet. Visible on
    /// the ledger, but unlinked from whichever internal transfer funded it.
    pub fn withdraw(
        env: Env,
        owner: Address,
        amount: i128,
        recipient: Address,
    ) -> Result<(), Error> {
        owner.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let bal = Self::balance_of(&env, &owner);
        if bal < amount {
            return Err(Error::InsufficientBalance);
        }
        Self::set_balance(&env, &owner, bal - amount);

        let token = Self::pool_token(&env)?;
        token::Client::new(&env, &token).transfer(
            &env.current_contract_address(),
            &recipient,
            &amount,
        );

        env.events()
            .publish((EVT, symbol_short!("withdraw")), (owner, amount));
        Ok(())
    }

    /// Private balance view, gated by ownership: only the address itself can read
    /// its shielded balance.
    pub fn get_shielded_balance(env: Env, address: Address) -> i128 {
        address.require_auth();
        Self::balance_of(&env, &address)
    }
}

#[cfg(test)]
mod test;
