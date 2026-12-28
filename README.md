# ARCANUM: Compliance Proofs for Payments on Stellar

A testnet prototype that settles a Stellar payment only after cryptographic proofs verify inside a Soroban contract.

## The Problem

A business paying people on a public ledger has two needs that pull against each other. It has to show that every recipient was screened, and it doesn't want to publish its payment relationships while doing so.

## What ARCANUM Does Today

* **Checks recipients before settlement.** A payment settles only if a proof shows the recipient is not on a register whose commitment is pinned in the contract.
* **Binds each proof to its payment.** A proof made for one recipient or amount is rejected for any other.
* **Offers two settlement routes.** One transfers XLM directly. The other moves balances inside a pool, with no token transfer event.

## What ARCANUM Does Not Do Today

* **It does not hide payments.** Sender, recipient and amount are public contract arguments on both routes, and pool balances are readable in contract storage.
* **It does not check KYC.** No circuit covers identity or KYC data.
* **It does not screen against the OFAC list.** The register is a 10-entry demo list, fixed at deploy time.
* **It does not give auditors access.** The disclosure screen is an interface mock-up with no encryption behind it.

## Live Demo

* **App**: https://arcanum.vercel.app
* **Network**: Stellar Testnet
* **Wallet**: Varial, formerly Freighter (Chrome extension required)

To test the full flow:

1. Install Varial and switch it to Testnet
2. Fund your testnet wallet at https://lab.stellar.org/account/fund
3. Connect your wallet in ARCANUM
4. Send a payment — watch the proof stages complete, sign with Varial, confirm the real txHash on Stellar testnet

## What the Proofs Show

The proofs decide whether a payment settles. Here is exactly what each circuit proves. A "private input" is one that is not sent on-chain. The proofs are not zero-knowledge yet, so they may leak information about these inputs. See [Known Limitations](#known-limitations).

### Circuit 1 — Compliance / Sanctions Check

* **Private inputs**: the sanctions register (10 hashed entries)
* **Public inputs**: recipient address hash, plus a Pedersen commitment over the
  register the proof was built with
* **Proves**: the recipient is not on the register, *and* the register used was
  the authority's real one
* **How the register is anchored**: the contract stores the authority's
  commitment at deploy time and rejects any proof whose commitment differs. The
  list is a private input, so without this a sender could delete themselves from
  it and still produce a valid proof. Check the pinned value yourself with
  `sanctions_root()` on either contract.
* **What goes on-chain**: the register's commitment, not its entries. The proof may
  still leak information about the entries. The recipient hash is public so the contract can bind
  the proof to the payment it authorizes; the recipient address is already a
  public argument of the call, so this discloses nothing further.
* **Honest scope**: this anchors a fixed-size 10-entry register, which suits a
  demo. A real OFAC list has thousands of entries and cannot be fed through the
  circuit whole — that needs non-membership against a sorted or sparse Merkle
  tree, where the prover supplies a short path. Note that a plain Merkle root
  does *not* give non-membership: "my computed root differs from the real root"
  is satisfied by any garbage path.

### Circuit 2 — Amount Range Proof

* **Private inputs**: wallet balance
* **Public inputs**: payment amount, minimum valid amount (1)
* **Proves**: amount > 0 AND amount ≤ wallet balance
* **What goes on-chain**: the amount is public, because the contract has to match it to
  the payment. The balance used in the proof is not sent, but the proof may still leak
  information about it
* **Honest scope**: the prover supplies the balance, so the proof does not show it is the
  real one. The token contract and the pool enforce real balances at settlement

Both proofs are generated client-side in the browser using Noir + Barretenberg (bb.js), then submitted to a Soroban smart contract on Stellar testnet for on-chain verification. If either proof fails, the contract reverts and no funds move.

## Tech Stack

| Layer | Technology |
| :--- | :--- |
| Blockchain | Stellar (Testnet) |
| Smart contracts | Soroban (Rust) |
| Circuit language | Noir (beta.9) |
| Proof engine | Barretenberg (bb 0.87.0, keccak transcripts) |
| Browser proof generation | bb.js (loaded at runtime from public/bb/) |
| Frontend | Next.js 15 (App Router), TypeScript |
| Wallet | Varial (via @stellar/varial-sdk) |
| Stellar SDK | @stellar/stellar-sdk |
| On-chain data | Stellar Horizon API (testnet) |

## Architecture

```
User fills payment form (recipient, amount)
        │
        ▼
[Browser — off-chain]
  Circuit 1: Compliance proof
  → Noir circuit hashes recipient address
  → Proves non-membership in sanctions list
  → Returns proof bytes

  Circuit 2: Amount range proof  
  → Proves amount > 0 AND amount ≤ balance
  → Returns proof bytes
        │
        ▼
[Varial — user signs]
  Transaction built with both proof bytes
  User approves in Varial popup
        │
        ▼
[Stellar Testnet — on-chain]
  Route A — verifier contract (visible settlement):
    Verifies both proofs → executes token transfer → emits proof-hash event
  Route B — shielded pool (Phase 5, when sender has a pool balance):
    Verifies both proofs → moves INTERNAL balances only → NO token transfer
    → emits proof-hash event. Sender, recipient and amount remain public call arguments
  Either route reverts with no state change if a proof is invalid.
        │
        ▼
[Frontend — result]
  Real txHash returned
  Transaction visible on Stellar testnet explorer
  Sender, recipient and amount: visible as call arguments
```

Shielded pool flow (Phase 5):

```
Deposit:   wallet ──(visible)──▶ arcanum_pool   (credits internal balance)
Transfer:  proofs ──▶ shielded_transfer ──▶ internal balances only (no token transfer event)
Withdraw:  arcanum_pool ──(visible)──▶ wallet   (debits internal balance)
```

## Contract Addresses (Stellar Testnet)

| Contract | Address |
| :--- | :--- |
| Payment Verifier | CDP2H73CQD22XK4JC5A32TDBDFKWA3UFADQMRZBCWKIWZQ35IM2B3PGA |
| Solvency Attestation | CDP2H73CQD22XK4JC5A32TDBDFKWA3UFADQMRZBCWKIWZQ35IM2B3PGA |
| Shielded Pool (`arcanum_pool`) | CD7NWAQOZNI3PG22AMXDMDK3LFCNWSJBBH46NDMTLJNV7B4FPXAGIKQQ |

Verification keys (VKs) are stored immutably in the contract. Changing a circuit requires redeploying.

The shielded pool holds the compliance + amount VKs and custodies XLM. Verified on
testnet: a pool transfer emits only a proof-hash event. Sender, recipient and amount
are still public as arguments of the call.

## Repo Structure

```
ARCANUM/
├── src/
│   ├── app/                    # Next.js App Router pages
│   ├── components/             # UI components
│   │   ├── views/              # Screen-level components
│   │   │   ├── Overview.tsx
│   │   │   ├── SendPayment.tsx
│   │   │   ├── ExplorerComparison.tsx
│   │   │   ├── CompliancePanel.tsx
│   │   │   └── TreasurySolvency.tsx
│   │   └── ui/                 # Shared UI primitives
│   ├── lib/
│   │   ├── zkProver.ts         # Noir proof generation (browser)
│   │   └── stellarZkService.ts # End-to-end payment orchestration
│   ├── config/
│   │   └── contracts.ts        # Deployed contract addresses
│   └── circuits/               # Compiled circuit JSON files
│       ├── compliance_circuit.json
│       └── amount_circuit.json
├── circuits/                   # Noir circuit source code
│   ├── README.md               # Pinned toolchain versions
│   ├── toy_circuit/            # Pipeline validation circuit
│   ├── compliance_circuit/     # Sanctions check circuit
│   ├── amount_circuit/         # Range proof circuit
│   ├── solvency_circuit/       # Assets > liabilities circuit
│   └── payroll_circuit/        # Payroll test circuit (no contract uses it)
├── contracts/
│   ├── arcanum_verifier/       # Verifier Soroban contract (Rust)
│   └── arcanum_pool/           # Shielded pool Soroban contract (Phase 5)
├── scripts/
│   ├── setup-toolchain.sh      # Pin nargo beta.9 + bb 0.87.0
│   └── deploy-pool.sh          # Deploy arcanum_pool to testnet
└── public/
    └── bb/                     # bb.js runtime bundle (auto-copied on pnpm install)
```

## How to Run Locally

### Prerequisites

* Node.js 18+
* pnpm (`npm install -g pnpm`)
* Varial browser extension

### Setup

```bash
git clone https://github.com/AGAkodi/ARCANUM
cd ARCANUM
pnpm install
```

The `postinstall` script automatically copies the `bb.js` bundle to `public/bb/`. No manual steps needed to run the app — the compiled circuits ship with the repo.

To **regenerate proofs** (only needed if you change a circuit), first pin the exact toolchain:

```bash
bash scripts/setup-toolchain.sh
```

### Environment variables

```bash
cp .env.example .env.local
```

There is exactly one:

```env
NEXT_PUBLIC_STELLAR_NETWORK=testnet
```

Contract addresses, the Soroban RPC and Horizon URLs are **not** environment
variables. They live in `src/config/contracts.ts`, keyed per network, so the one
setting above swaps all of them together. Keeping them out of the environment
means a deployment cannot end up pointed at a half-updated set of addresses.

### Run

```bash
pnpm dev
```

Open `http://localhost:3000`, connect Varial (set to Testnet), fund your wallet at `lab.stellar.org/account/fund`, and send a payment.

### Tests

```bash
pnpm test                      # TypeScript: proof byte-packing and address hashing
cd contracts && cargo test     # Soroban contracts, incl. proof-replay regressions
cd circuits/<name> && nargo test
```

`pnpm test` covers the seam between the browser prover and the contracts. Both
`publicInputsToBytes` and `hashToField` are reproduced independently in Rust
(`expect_field_at` and `recipient_field`), and a mismatch throws nowhere: the
proof still verifies and the contract simply rejects every legitimate payment
with `RecipientMismatch`. The tests compare against the checked-in circuit
artifacts, which bb writes, so a bb or nargo bump that changes the encoding
fails locally instead of in production.

## Toolchain (Circuits)

Pinned versions — do not upgrade without redeploying the contract:

* **nargo**: `1.0.0-beta.9`
* **bb**: `0.87.0` (keccak transcripts)
* **Binaries**: `~/.zbank-toolchain/{nargo/nargo, bb/bb}`

Pin them in one step (installs the exact versions without clobbering any default
nargo/bb on your PATH):

```bash
bash scripts/setup-toolchain.sh
```

### Regenerating proofs

With `NARGO=~/.zbank-toolchain/nargo/nargo` and `BB=~/.zbank-toolchain/bb/bb`, from a
circuit directory (e.g. `circuits/amount_circuit`):

```bash
$NARGO execute
$BB prove --scheme ultra_honk --oracle_hash keccak \
  --bytecode_path target/amount_circuit.json --witness_path target/amount_circuit.gz \
  --output_path target --output_format bytes_and_fields
```

The `--oracle_hash keccak` flag is mandatory — without it the proof uses a poseidon
transcript and the Soroban verifier rejects it. Full details in `circuits/README.md`.

## What's Real vs What's Not Built

We're being honest about this as the hackathon brief requests.

| Feature | Status | Notes |
| :--- | :--- | :--- |
| Wallet connect (Varial) | ✅ Real | Live Varial integration |
| Compliance proof | ✅ Real | Real Noir circuit, real proof bytes |
| Amount range proof | ✅ Real | Real Noir circuit, real proof bytes |
| On-chain proof verification | ✅ Real | Soroban contract on Stellar testnet |
| Varial signing | ✅ Real | Tested end-to-end, real txHash |
| Stellar transaction | ✅ Real | Funds move on testnet |
| Live wallet balance | ✅ Real | Horizon API |
| Compliance failure case | ✅ Real | Sanctioned recipient blocks payment |
| Pool transfers with no token event | ✅ Real | `arcanum_pool` moves internal balances and emits only a proof hash. Sender, recipient and amount stay public as call arguments. |
| Transfer amount hiding | ❌ Not built | Amounts are public on both routes. |
| KYC checks | ❌ Not built | No circuit covers KYC data. |
| OFAC screening | ❌ Not built | The register is a 10-entry demo list. |
| Selective disclosure keys | ❌ Not built | The screen is a mock-up. No encryption, keys or revocation |
| Recurring payments | ❌ Not built | A concept card in the app only |
| Payroll | 🔵 Circuit only | Real Noir circuit — `nargo test` 3/3, UltraHonk proof verifies (14,592 B). No contract uses it. |
| Escrow | ❌ Not built | A concept card in the app only |
| Solvency attestation | 🟡 Demo only | Live on testnet, but inputs are self-reported and the proof is not tied to an institution, so one institution can reuse another's proof. |
| Payment history persistence | ✅ Real | Saved per wallet in this browser (localStorage) |

## Known Limitations

### Payments are not private
Sender, recipient and amount are public arguments of `verify_payment` and
`shielded_transfer`, so anyone reading the transaction sees them. Pool balances are plaintext
`i128` values in contract storage. `get_shielded_balance` asks for the owner's authorization,
but that does not stop anyone reading the storage entry directly. The pool route removes the
token transfer event and nothing more.

### Proofs are not zero-knowledge yet
Proofs are generated without Barretenberg's zero-knowledge mode, and the current verifier does not support it. A proof shows a statement is true but may leak information about its private inputs. Moving to zero-knowledge mode is planned.

### Pool withdrawals are not screened
`withdraw` can pay any address the pool balance owner chooses. It needs no compliance proof and
does not check the address against the register.

### The sanctions register is a demo
It holds 10 entries, is pinned at deploy time and cannot be updated without a redeploy.

### Solvency proofs can be reused
The solvency circuit has no public inputs, so a proof is not tied to the institution that
posts it. Any account can submit a proof copied from another account's transaction.

### Testnet only
ARCANUM runs on Stellar Testnet only. The contracts and circuits are unaudited.

### Single-device proof generation
Proof generation runs client-side in the browser. On slower devices, the compliance circuit can take 10-30 seconds. A prover service would resolve this for production.

## Roadmap

| Phase | Feature | Status |
| :--- | :--- | :--- |
| Phase 5 | Pool transfers with no token transfer event | ✅ Deployed + verified on testnet |
| Phase 5b | Payroll circuit | 🔵 Circuit only (`nargo test` 3/3, proof verifies). No contract uses it |
| Phase 5c | Pinned toolchain setup script | ✅ `scripts/setup-toolchain.sh` |
| Phase 6 | Real selective disclosure with encryption keys | Planned |
| Phase 8 | Payment history persistence | ✅ Done (localStorage) |

## Team

Built for the Real-World ZK on Stellar Hackathon

* **Name**: DGrayArea (Circuits + Soroban Contract)
* **Name**: Monarch (@0xMonarch) (Product, UI/UX, Frontend Integration)

## Resources

* [Stellar Docs](https://developers.stellar.org/)
* [Noir Language](https://noir-lang.org/)
* [Barretenberg](https://github.com/AztecProtocol/barretenberg)
* [Soroban Smart Contracts](https://soroban.stellar.org/)
* [Varial Wallet](https://varialwallet.com/)
* [rs-soroban-ultrahonk verifier](https://github.com/yugocabrio/rs-soroban-ultrahonk)
* [Stellar Expert Testnet Explorer](https://stellar.expert/explorer/testnet/)
