# ARCANUM Architecture

Describes the code as deployed on Stellar Testnet. Last updated December 2026.

## 1. Overview

ARCANUM is a testnet prototype that gates Stellar payments on cryptographic compliance proofs. A payment settles only if two cryptographic proofs verify inside a contract: the recipient is not on a sanctions register, and the amount is in range. Proofs are generated in the browser, signed with Varial, and verified with Stellar's BN254 host functions.

Two settlement routes exist, chosen per payment:

- Verified route: `arcanum_verifier.verify_payment` verifies both proofs, then transfers native XLM.
- Shielded route: `arcanum_pool.shielded_transfer` verifies the same proofs, then moves value between internal pool balances with no token transfer.

Why Stellar: the BN254 host functions (Protocol 25, extended in 26) make UltraHonk verification practical inside a contract, the `keccak256` host function hashes proofs, the Stellar Asset Contract (SEP-41) custodies XLM, and `require_auth` with Varial handles signing. The app uses Soroban RPC to simulate, submit and poll transactions (`getEvents` is planned) and Horizon for balances and records.

## 2. System

```mermaid
flowchart LR
  subgraph Browser["Operator browser"]
    UI["Next.js dashboard"]
    PROVER["Noir and bb.js prover (WASM)"]
  end
  FR["Varial wallet"]
  subgraph Stellar["Stellar Testnet"]
    RPC["Soroban RPC"]
    HZ["Horizon"]
    VER["arcanum_verifier"]
    POOL["arcanum_pool"]
    SAC["Native XLM SAC (SEP-41)"]
  end
  UI --> PROVER
  UI --> FR
  UI --> RPC
  UI --> HZ
  RPC --> VER
  RPC --> POOL
  VER --> SAC
  POOL --> SAC
```

Code: circuits in `circuits/`, contracts in `contracts/`, browser prover in `src/lib/zkProver.ts`, Stellar service in `src/services/stellarZkService.ts`, contract IDs in `src/config/contracts.ts`. The dashboard's Explorer screen compares the record saved in the browser with the details that are public on-chain.

| Contract (Testnet) | ID |
|---|---|
| arcanum_verifier | `CDP2H73CQD22XK4JC5A32TDBDFKWA3UFADQMRZBCWKIWZQ35IM2B3PGA` |
| arcanum_pool | `CD7NWAQOZNI3PG22AMXDMDK3LFCNWSJBBH46NDMTLJNV7B4FPXAGIKQQ` |
| Native XLM SAC | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |

## 3. Payment flow

```mermaid
sequenceDiagram
  participant U as Operator
  participant B as Browser prover
  participant F as Varial
  participant R as Soroban RPC
  participant P as arcanum_pool
  U->>B: recipient and amount
  B->>B: compliance proof and amount proof
  B->>R: simulate shielded_transfer
  R-->>B: auth entries and resource fees
  B->>F: sign transaction
  F-->>B: signed XDR
  B->>R: sendTransaction
  R->>P: shielded_transfer
  P->>P: binding checks, two verifications, balance update
  P-->>R: proof hash event
  B->>R: poll getTransaction
```

1. The operator enters a recipient and an amount in stroops.
2. The browser proves compliance against the sanctions register and proves the amount range using the sender's Horizon balance. The register is a one-entry demo list. For the sanctioned-case demo the UI also adds the recipient when the address contains the text SANCTION or the demo toggle is on, so a real sanctioned address outside the demo list would pass.
3. `prepareTransaction` simulates the call, which rejects a bad proof or an insufficient balance before signing. Varial signs, then the transaction is submitted and polled. A failure reverts the whole invocation.
4. The dashboard links the explorer and shows the proof hash returned by the contract.

The verified route follows the same steps and ends with a native token transfer.

## 4. Circuits

| Circuit | Private inputs | Public inputs | Statement |
|---|---|---|---|
| `compliance_circuit` | `sanctions_list[10]` | `recipient_hash`, and the returned commitment of the list | Recipient hash differs from every entry, and the list matches a commitment the contract checks |
| `amount_circuit` | `balance` | `amount`, `min_amount` | `min_amount <= amount <= balance` |
| `solvency_circuit` | `total_assets`, `total_liabilities` | none | `total_assets > total_liabilities` |
| `payroll_circuit` | `salaries[4]`, `employee_hashes[4]`, `pool_balance` | `approved_employees[10]`, `min_balance_after` | Pool covers the batch and every payee is approved. Not yet wired on-chain |

Noir `1.0.0-beta.9` and Barretenberg `0.87.0` produce UltraHonk proofs with a keccak transcript (14,592 bytes each), pinned in `scripts/setup-toolchain.sh`. A recipient is encoded as the SHA-256 of its strkey, truncated to 31 bytes, in both TypeScript and the contracts.

## 5. Soroban contracts

Built with `soroban-sdk 26.0.1` for `wasm32v1-none`. Verification uses the `ultrahonk_soroban_verifier` crate from `yugocabrio/rs-soroban-ultrahonk`, pinned to a fixed revision.

| Contract | Function | Effect |
|---|---|---|
| verifier | `verify_payment` | Binds and verifies both proofs, then transfers the token. Returns the proof hash |
| verifier | `attest_solvency` | Verifies a solvency proof and stores a timestamped attestation per institution |
| pool | `deposit`, `withdraw` | Moves XLM in and out and credits or debits the internal balance |
| pool | `shielded_transfer` | Binds and verifies both proofs, then updates internal balances. No token transfer. Returns the proof hash |

Reads: `get_solvency_attestation`, `get_shielded_balance`, `sanctions_root`, `vk_bytes`.

Storage: verification keys and the sanctions commitment are set once in the constructor (instance storage). Solvency attestations are keyed per institution (instance storage). Pool balances are in persistent storage. The pool's token is a constructor parameter, and only native XLM has been exercised.

Checks before any effect: sender authorization, recipient hash equals the proof's public input (`RecipientMismatch`), sanctions commitment equals the pinned root (`SanctionsRootMismatch`), and amount equals the proof's public amount (`AmountMismatch`). Each proof is then length-checked and verified in turn, compliance first. These checks stop a valid proof being replayed for another recipient, another amount, or a sanctions list the sender chose.

Events: payment and transfer events carry only the proof hash, `keccak256(compliance_proof || amount_proof)`, which both functions also return. Deposit and withdraw events carry the address and amount in plaintext.

There is no admin, upgrade path or pause. Changing or adding a circuit means a new contract generation, with balances moved by `withdraw` and `deposit`.

## 6. Privacy model and known limits

| Item | Verified route | Shielded route |
|---|---|---|
| Sender, recipient, amount | Visible as call arguments and in the token transfer event | Visible as call arguments. No transfer event |
| Sanctions register | Only its commitment is sent on-chain | Same |
| Internal pool balances | Not applicable | Plaintext in contract storage |
| Deposit and withdraw amounts | Not applicable | Visible |

Stated plainly, the shielded route today removes the token transfer and its event but does not hide sender, recipient or amount from someone reading the transaction. ARCANUM's current value is the compliance layer: a recipient is proven clear of a register whose entries are not sent on-chain, proofs are bound to the payment they authorize, and the route is chosen per payment. Hiding amounts and counterparties is being built elsewhere in the ecosystem, including Confidential Tokens and Nethermind's Stellar Private Payments.

Known limits:

1. The balance in the amount proof is prover-supplied. Funds stay safe because the token and the pool enforce real balances, but the proof does not guarantee it.
2. The solvency attestation demonstrates the mechanism. Its inputs are self-reported, and the circuit has no public inputs, so a proof can be reused by another institution.
3. The sanctions register is a fixed 10-entry list, committed with a Pedersen hash and pinned at deploy. Testnet uses a demo list. The sender holds the full list. Its entries are not sent on-chain, but the demo list is in this repository. A production register needs Merkle non-membership.
4. The contracts do not extend TTLs, and per-institution attestations sit in instance storage. Both are archival risks on a live network.
5. There is no upgrade or pause path.
6. Selective disclosure is interface only today.
7. Proofs are generated without Barretenberg's zero-knowledge mode, and the current verifier does not support it. A proof shows a statement is true but may leak information about its private inputs. Moving to zero-knowledge mode is planned.

Resolved from the August 2026 independent review: proofs are bound to the payment, the sanctions commitment is pinned on-chain, attestations are keyed per institution, and the toolchain script and toy circuit test were fixed.

## 7. Planned work

Scope is being narrowed after the SCF #46 review. This section will be updated once the new design is settled.

## 8. Testing, open source and ecosystem fit

Testing: the contracts have 8 tests (verifier) and 9 (pool). Every circuit has `nargo test` cases with `should_fail` checks, and Vitest pins the encoding helpers. Run `cargo test`, `nargo test` and `pnpm test`.

Open source: the repository is public under the MIT license, covering contracts, circuits, frontend, scripts and docs. Compiled circuit artifacts and a pinned toolchain let deployments be reproduced from source.

Ecosystem fit: SDF's Confidential Tokens and teams such as Nethermind are building privacy rails. ARCANUM works one layer up, with compliance proofs bound to the payment, a per-payment choice of route and an operator-facing product. It reuses the UltraHonk verifier crate, Varial, the Stellar SDK and the SAC.

## References

- Stellar threat modeling guide: https://developers.stellar.org/docs/build/security-docs/threat-modeling
- Stellar monitoring plan template (builders): https://developers.stellar.org/docs/build/security-docs/monitoring/monitoring-template-builders
- UltraHonk Soroban verifier: https://github.com/yugocabrio/rs-soroban-ultrahonk
- Repository: https://github.com/AGAkodi/ARCANUM
