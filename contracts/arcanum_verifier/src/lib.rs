#![no_std]
//! ΛRCΛNUM on-chain gatekeeper.
//!
//! Verifies UltraHonk ZK proofs (compliance + amount range) and executes the
//! token transfer only if both proofs hold. Emits events carrying the proof
//! hash — never the private inputs. Also stamps solvency attestations.
//!
//! The three verification keys are immutable: set once at deploy time via the
//! constructor, with no admin or upgrade path. Callers can audit them through
//! `vk_bytes`.
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, token, Address, Bytes,
    BytesN, Env, Symbol,
};
use ultrahonk_soroban_verifier::{UltraHonkVerifier, VkLoadError, PROOF_BYTES};

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    VkCompliance,
    VkAmount,
    VkSolvency,
    /// Solvency attestation, keyed by the institution that posted it. Keyed
    /// globally at first, which meant any institution silently overwrote every
    /// other one's attestation, and the dashboard showed whoever attested last.
    Solvency(Address),
    /// Commitment to the compliance authority's sanctions list. Pinned at
    /// deploy time alongside the VKs and immutable for the same reason.
    SanctionsRoot,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SolvencyAttestation {
    pub timestamp: u64,
    pub ledger: u32,
    pub proof_hash: BytesN<32>,
}

#[contracterror]
#[repr(u32)]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum Error {
    /// Constructor has already run; VKs are immutable.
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
    /// Cryptographic verification of the solvency proof failed.
    SolvencyProofInvalid = 7,
    /// Public inputs blob is shorter than the field element it must contain.
    PublicInputsMalformed = 8,
    /// The compliance proof was produced for a different recipient.
    RecipientMismatch = 9,
    /// The amount proof was produced for a different amount.
    AmountMismatch = 10,
    /// Amount is negative or will not fit the circuit's u64.
    AmountOutOfRange = 11,
    /// Constructor never stored a sanctions commitment.
    SanctionsRootNotSet = 12,
    /// The compliance proof was built against a different sanctions list.
    SanctionsRootMismatch = 13,
}

const EVT: Symbol = symbol_short!("arcanum");

#[contract]
pub struct ArcanumVerifier;

impl ArcanumVerifier {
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
        let vk_bytes: Bytes = env
            .storage()
            .instance()
            .get(&key)
            .ok_or(Error::VkNotSet)?;
        let verifier = UltraHonkVerifier::new(env, &vk_bytes).map_err(|_| Error::VkInvalid)?;
        verifier
            .verify(env, proof, public_inputs)
            .map_err(|_| failure)
    }

    /// The field element the prover puts at public-input slot 0 of the
    /// compliance proof, for a given recipient.
    ///
    /// This must reproduce `hashToField` in `src/lib/zkProver.ts` byte for byte:
    /// SHA-256 over the recipient's strkey, truncated to 31 bytes so the value
    /// is always below the BN254 modulus, then left-padded into a 32-byte field
    /// element. Truncating to 31 is what forces the leading zero byte.
    ///
    /// If these two ever drift apart, every legitimate payment is rejected
    /// rather than silently allowed, which is the safe direction — but the
    /// round-trip test in test.rs exists so it is caught before deploy.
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
            // `get` is safe here: the length was just checked.
            if inputs.get(start + i).unwrap_or(0) != expected[i as usize] {
                return Err(on_mismatch);
            }
        }
        Ok(())
    }

    /// The field element the prover puts at public-input slot 0 of the amount
    /// proof. The circuit takes a `u64`, so it lands in the low 8 bytes of a
    /// big-endian 32-byte field element.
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
}

#[contractimpl]
impl ArcanumVerifier {
    /// Set the three circuit VKs once at deploy time.
    pub fn __constructor(
        env: Env,
        vk_compliance: Bytes,
        vk_amount: Bytes,
        vk_solvency: Bytes,
        sanctions_root: BytesN<32>,
    ) -> Result<(), Error> {
        if env.storage().instance().has(&DataKey::VkCompliance) {
            return Err(Error::AlreadyInitialized);
        }
        Self::store_vk(&env, DataKey::VkCompliance, &vk_compliance)?;
        Self::store_vk(&env, DataKey::VkAmount, &vk_amount)?;
        Self::store_vk(&env, DataKey::VkSolvency, &vk_solvency)?;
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

    /// Return a stored VK for auditability.
    pub fn vk_bytes(env: Env, key: DataKey) -> Result<Bytes, Error> {
        env.storage().instance().get(&key).ok_or(Error::VkNotSet)
    }

    /// The on-chain gate for a confidential payment.
    ///
    /// Verifies the compliance proof (recipient not sanctioned) and the amount
    /// range proof on-chain. Only if BOTH hold does the token transfer
    /// execute; any failure reverts the whole invocation and no funds move.
    /// Emits a `("arcanum","payment")` event carrying only the proof hash.
    #[allow(clippy::too_many_arguments)]
    pub fn verify_payment(
        env: Env,
        sender: Address,
        recipient: Address,
        token: Address,
        amount: i128,
        compliance_inputs: Bytes,
        compliance_proof: Bytes,
        amount_inputs: Bytes,
        amount_proof: Bytes,
    ) -> Result<BytesN<32>, Error> {
        sender.require_auth();

        // Bind each proof to THIS payment before trusting it.
        //
        // Verifying a proof only shows it is internally consistent with the
        // public inputs handed in alongside it. Both are supplied by the caller,
        // so without these two checks a proof generated once for a clean
        // recipient and a small amount verifies just as happily when replayed
        // against a sanctioned recipient or a larger amount. Cross-checking the
        // proof's public inputs against the call's own arguments is what makes
        // the compliance and range guarantees per-transaction.
        Self::expect_field_at(
            &compliance_inputs,
            0,
            &Self::recipient_field(&env, &recipient),
            Error::RecipientMismatch,
        )?;
        // Slot 1 is the circuit's commitment over the sanctions list it used.
        // The list is a private input, so without this a sender could simply
        // omit themselves from it and still produce a valid proof.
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

        token::Client::new(&env, &token).transfer(&sender, &recipient, &amount);

        let hash = Self::proof_hash(&env, &compliance_proof, &amount_proof);
        env.events()
            .publish((EVT, symbol_short!("payment")), hash.clone());
        Ok(hash)
    }

    /// Verify a solvency proof and stamp it on-chain with the ledger time.
    /// The balance sheet itself never leaves the prover.
    pub fn attest_solvency(
        env: Env,
        institution: Address,
        public_inputs: Bytes,
        proof: Bytes,
    ) -> Result<SolvencyAttestation, Error> {
        // Without this, anyone could post an attestation in an institution's
        // name. The function previously took no caller identity at all.
        institution.require_auth();

        Self::verify_with(
            &env,
            DataKey::VkSolvency,
            &public_inputs,
            &proof,
            Error::SolvencyProofInvalid,
        )?;

        let attestation = SolvencyAttestation {
            timestamp: env.ledger().timestamp(),
            ledger: env.ledger().sequence(),
            proof_hash: env.crypto().keccak256(&proof).to_bytes(),
        };
        env.storage()
            .instance()
            .set(&DataKey::Solvency(institution.clone()), &attestation);
        // Institution goes in the topics so attestations can be filtered per
        // institution; the data stays the proof hash and nothing else.
        env.events().publish(
            (EVT, symbol_short!("solvency"), institution),
            attestation.proof_hash.clone(),
        );
        Ok(attestation)
    }

    /// Latest solvency attestation posted by `institution`, if any.
    pub fn get_solvency_attestation(
        env: Env,
        institution: Address,
    ) -> Option<SolvencyAttestation> {
        env.storage().instance().get(&DataKey::Solvency(institution))
    }
}

#[cfg(test)]
mod test;
