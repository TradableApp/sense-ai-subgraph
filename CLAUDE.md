# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

The Graph subgraph for indexing SenseAI on-chain data. Provides a GraphQL API for querying blockchain events and state related to the SenseAI protocol (deployed on Base). Written in AssemblyScript.

## Scripts

| Command | Purpose |
|---------|---------|
| `bun run config:localnet` | Generate config/localnet.json from env vars (see below) |
| `bun run prepare:localnet` | Generate subgraph.yaml for local network |
| `bun run prepare:testnet` | Generate subgraph.yaml for Base Sepolia testnet |
| `bun run prepare:mainnet` | Generate subgraph.yaml for Base mainnet |
| `bun run codegen` | Generate AssemblyScript types from schema |
| `bun run build` | Build the subgraph |
| `bun run create-local` | Create subgraph on local Graph node |
| `bun run remove-local` | Remove subgraph from local Graph node |
| `bun run deploy-local` | Prepare + codegen + build + deploy locally |
| `bun run deploy:testnet` | Deploy to The Graph Studio (testnet) |
| `bun run deploy:mainnet` | Deploy to The Graph Studio (mainnet) |
| `bun run test` | Run all subgraph tests (matchstick-as) and the Node script tests |
| `bun run test:scripts` | Node `node:test` suites under `scripts/` (parity probe contract tests, no network) |
| `bun run parity:testnet` | Live indexing-parity probe against Base Sepolia (`scripts/parity-probe.js`) — the sense-ai-e2e run-day stage |

There is no single-test command — `graph test` runs all tests via matchstick-as.

**Required order for any schema or ABI change:**
```
bun run prepare:<network> && bun run codegen && bun run build
```

### Localnet Config Regeneration

The `config/localnet.json` file is regenerable. Use this when deploying to a fresh Hardhat node with new contract addresses:

```bash
# Regenerate config with default addresses (Hardhat deterministic)
bun run config:localnet

# Regenerate with custom contract addresses
EVMAI_AGENT_ADDRESS=0x... EVMAI_AGENT_ESCROW_ADDRESS=0x... START_BLOCK=100 bun run config:localnet

# Or point at the e2e orchestrator's canonical addresses.json
ADDRESSES_FILE=/abs/path/addresses.json bun run config:localnet
```

Input sources, in precedence order (first wins):
1. Explicit env vars (all optional):
   - `EVMAI_AGENT_ADDRESS`: EVMAIAgent proxy address
   - `EVMAI_AGENT_ESCROW_ADDRESS`: EVMAIAgentEscrow proxy address
   - `START_BLOCK`: Block height to start indexing from
2. `ADDRESSES_FILE`: path to the flat `addresses.json` the e2e orchestrator (`sense-ai-e2e`) writes — `{ "chainId": 31337, "token": "0x..", "feeToken": "SENSE", "EVMAIAgent": "0x..", "EVMAIAgentEscrow": "0x.." }` (`feeToken` is the token's symbol). Read via the `EVMAIAgent` / `EVMAIAgentEscrow` keys.
3. Hardhat deterministic defaults — `EVMAIAgent` `0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9`, `EVMAIAgentEscrow` `0x5FC8d32690cc91D4c39d9d3abcBD16989F875707`, `startBlock` `0`. A **Warning** is logged whenever an address falls back to a default, so a missing input can't silently masquerade as success.

The generator (`scripts/gen-localnet-config.js`) validates address format and block number before writing.

## Architecture

### Two contract data sources

`subgraph.template.yaml` defines two Ethereum data sources that feed into a single GraphQL schema:

- **EVMAIAgent** (`src/evmai-agent.ts`) — chat and conversation logic: conversations, messages, search deltas, prompt requests, branching, metadata updates; and the oracle set and the oracle encryption key
- **EVMAIAgentEscrow** (`src/evmai-agent-escrow.ts`) — financial logic: payments (escrow lifecycle), spending limits (per-user plans), prompt cancellations; and the fees and the treasury

Both handlers write to the shared `Activity` entity to produce a unified audit log.

### Multi-network config

`subgraph.yaml` is generated (not hand-edited) from `subgraph.template.yaml` + a Mustache config:

| File | Network |
|------|---------|
| `config/localnet.json` | Local Graph node |
| `config/base-testnet.json` | Base Sepolia |
| `config/base-mainnet.json` | Base mainnet |

Contract addresses and `startBlock` values live in these config files.

**One subgraph deployment per escrow.** Each config names one agent and one escrow, and `ProtocolConfig` and `FeeConfig` are singletons (id `"singleton"`, `schema.graphql`; loaded by that id in `src/evmai-agent.ts` and `src/evmai-agent-escrow.ts`). A subgraph that indexed a second escrow would write its fees and treasury over the first one's, so a new agent and escrow pair gets a deployment of its own, with its own config and start block.

### Schema entity relationships

```
Conversation (mutable)
  ├── messages: [Message] (immutable)
  │     └── searchDelta: SearchDelta (immutable, optional)
  ├── promptRequests: [PromptRequest] (mutable)
  └── branchedFrom: Conversation (optional)

Payment (mutable) — keyed by escrowId
SpendingLimit (mutable) — keyed by user address (one per user)
Activity (immutable) — keyed by txHash-logIndex (a cancel's CANCEL_RETURN row: txHash-logIndex-return)
PendingDirectPayment (mutable, short-lived) — keyed by tx hash; escrow payment amounts waiting for their agent event
AgentJob (immutable) — keyed by txHash-logIndex; one per AgentJobSubmitted
RegenerationRequest (immutable) — keyed by txHash-logIndex; one per RegenerationRequested

ProtocolConfig (mutable singleton) — escrow address, treasury address, oracle encryption key
FeeConfig (mutable singleton) — the four fees
Oracle (mutable) — keyed by address; one per address that has ever held the oracle role
OracleChange / TreasuryChange / FeeChange (immutable) — keyed by txHash-logIndex
```

### Key design invariants

- **`PromptRequest.id` = `answerMessageId`** — this is the only ID available at cancellation time, so it's used as the primary key instead of `promptMessageId`. The escrowId also maps to `answerMessageId`, enabling cross-referencing between the two contracts.
- **Oracles are a set, not one address.** The agent authorizes oracles through a role (`ORACLE_ROLE`, OpenZeppelin `RoleGranted` / `RoleRevoked`), and a rotation is meant to add the new oracle before removing the old one; the set can also be empty. `Oracle.active` is the current answer (`oracles(where: { active: true })`); there is no single `oracleAddress`. The handlers ignore every role except `ORACLE_ROLE`.
- **Current value plus change history.** `ProtocolConfig` and `FeeConfig` hold the current value only. Every oracle, key, treasury and fee change is also written as its own immutable record (`OracleChange`, `TreasuryChange`, `FeeChange`) with the value before (null for the first one seen), the value after, the block, the time and the transaction. `txFrom` on every record is the account that sent the transaction, which under a multisig is the account that executed it, not the multisig. `OracleChange.caller` (role records only) is the account that called the contract: the owner, or an oracle giving up its own role.
- **`Conversation.lastMessageCreatedAt` is bumped on any state change** (new message, cancellation, refund, metadata update) so the sync service always picks up the change.
- **`Activity` is the unified audit trail** — every billable user action creates one. `amount` is negative for costs and positive for money returned to the user (in wei). Types: `CONVERSATION`, `BRANCH`, `METADATA_UPDATE`, `CANCEL`, `CANCEL_RETURN`, `REFUND`, `PLAN_UPDATE`, `PLAN_REVOKE`. A cancel writes two rows from the escrow's `CancellationSettled(escrowId, user, fee, returned)`: `CANCEL` for minus the fee the event carries (id `txHash-logIndex`) and `CANCEL_RETURN` for plus the escrowed amount the cancel released, `fee + returned` (id `txHash-logIndex-return`), so the prompt's `CONVERSATION` row, `CANCEL` and `CANCEL_RETURN` sum to minus the fee. The fee comes out of the escrowed amount, so what reaches the wallet is `returned`. Neither row needs `FeeConfig` or the `Payment`.
- **Branch and metadata-update fees come from the escrow's `DirectPaymentProcessed(user, amount)`.** The escrow emits it before the agent's `BranchRequested` / `MetadataUpdateRequested` in the same transaction, and graph-node runs a block's events in log order across data sources. `handleDirectPaymentProcessed` appends the amount to `PendingDirectPayment` (id = tx hash, parallel `users` / `amounts` lists); the agent's handler takes and removes the first entry for its user, so two paid actions in one transaction each get their own amount, in order, and an entry for another user is left alone. The entity is removed once empty. With no entry for the transaction and user (an escrow that does not emit the event) the handler logs a warning and reads `FeeConfig` as below. With these contracts the event's amount is the same number as the fee in force (`FeeConfig` follows the fee events in log order), so what this gains is not a different amount but independence from `FeeConfig` being complete: a fee whose `*FeeUpdated` was never indexed (a start block after `initialize`) would otherwise be recorded as 0. Known limit: a `PendingDirectPayment` that no agent event takes is never removed and its payment gets no `Activity` row; the current contracts cannot produce one (the agent's call is in the same transaction, so a failure reverts both), but an escrow linked to an agent this subgraph does not index, or an upgrade that stops emitting the agent's event, would. Nothing reports it, so a non-empty `pendingDirectPayments` query is the sign to look for.
- **`createActivity()` is duplicated** in both mapping files — this is intentional due to AssemblyScript's lack of cross-file shared helpers in The Graph's module system.
- **A fee on `FeeConfig` is null until its own `*FeeUpdated` event is indexed.** Every reader must check for null before using one; the entity existing does not mean all four fees are known.
- **Other fees are read from the indexed `FeeConfig` entity** (populated by the `*FeeUpdated` events, including on `initialize`) when recording `Activity.amount`: the branch and metadata-update fees, and only when no `DirectPaymentProcessed` was seen (a cancel's fee comes from its own event) — **not** via `eth_calls`. This follows [The Graph's "avoid eth_calls" best practice](https://thegraph.com/docs/en/subgraphs/best-practices/avoid-eth-calls/) and avoids a graph-node↔Hardhat localnet incompatibility (graph-node sends both `input` and `data` in `eth_call`; Hardhat 2.22+ rejects the duplicate, stalling indexing). If `FeeConfig` is unset (no fee event seen yet) the amount falls back to 0.

### Testing

Tests use `matchstick-as` (The Graph's unit testing framework). Test files live in `tests/`:
- `evmai-agent.test.ts` — handler tests using mock events
- `evmai-agent-utils.ts` — mock event factory helpers

### Live indexing-parity probe

`scripts/parity-probe.js` is the only live check of the subgraph (matchstick covers mapping logic
offline). Over a block range it pulls `PromptSubmitted`, `AnswerMessageAdded`, `PaymentEscrowed`
and `PaymentFinalized` from the RPC and compares ids and fields against `PromptRequest`, assistant
`Message` and `Payment` in BOTH directions (events never indexed, entities never emitted), after
waiting for the subgraph head to reach the window's end. Ids are the mappings' decimal strings;
`escrowId == answerMessageId == assistant Message id`. Env: `RPC_URL`/`GRAPH_URL`/`FROM_BLOCK`
(or the runner's `TESTNET_RPC_URL`/`TESTNET_GRAPH_URL`/`TESTNET_RUN_FROM_BLOCK`), optional
`TO_BLOCK` (default chain head), `PARITY_LOG_CHUNK` (default 200 — the public Base Sepolia RPC
refuses wider `eth_getLogs`), `PARITY_REPORT_FILE`. Exit 0 parity, 1 gaps or head lag (each gap
named by kind and id), 2 configuration/network error. The RPC URL is never printed beyond its
host. Contract tests run on a recording of Base Sepolia blocks 48212900-48216700
(`scripts/fixtures/`); re-record with the same shape if the schema's ids ever change.

### Event → Handler Map

| Event | Contract | Handler | Key Side Effect |
|-------|----------|---------|----------------|
| `ConversationAdded` | EVMAIAgent | `handleConversationAdded` | Creates `Conversation` entity; changes nothing when it already exists |
| `ConversationBranched` | EVMAIAgent | `handleConversationBranched` | Creates the branch's `Conversation` (`branchedFrom` set); changes nothing when it already exists |
| `PromptSubmitted` | EVMAIAgent | `handlePromptSubmitted` | Creates `PromptRequest` (id = `answerMessageId`) + `Message` |
| `AnswerMessageAdded` | EVMAIAgent | `handleAnswerMessageAdded` | Updates `PromptRequest.isAnswered = true`; creates answer `Message` |
| `PromptCancelled` | EVMAIAgent | `handlePromptCancelled` (Agent) | Sets `PromptRequest.isCancelled = true` |
| `CancellationSettled` | EVMAIAgentEscrow | `handleCancellationSettled` | Creates `CANCEL` and `CANCEL_RETURN` `Activity` rows from the event's amounts; sets `Payment.status = CANCELLED` — does NOT touch `PromptRequest`. The escrow's own `PromptCancelled` is not indexed |
| `DirectPaymentProcessed` | EVMAIAgentEscrow | `handleDirectPaymentProcessed` | Queues the amount on `PendingDirectPayment` (id = tx hash) for the agent's branch / metadata handler |
| `PaymentEscrowed` | EVMAIAgentEscrow | `handlePaymentEscrowed` | Creates `Payment` (id = `answerMessageId`) |
| `PaymentFinalized` | EVMAIAgentEscrow | `handlePaymentFinalized` | Sets `PromptRequest.isAnswered = true`; finalises `Payment` |
| `PaymentRefunded` | EVMAIAgentEscrow | `handlePaymentRefunded` | Sets `PromptRequest.isRefunded = true`; updates `Payment` |
| `SpendingLimitSet` | EVMAIAgentEscrow | `handleSpendingLimitSet` | Upserts `SpendingLimit` (id = user address) |
| `SpendingLimitCancelled` | EVMAIAgentEscrow | `handleSpendingLimitCancelled` | `store.remove('SpendingLimit', userAddress)` |
| `BranchRequested` | EVMAIAgent | `handleBranchRequested` | `BRANCH` Activity for the queued `DirectPaymentProcessed` amount, else `FeeConfig.branchFee` |
| `MetadataUpdateRequested` | EVMAIAgent | `handleMetadataUpdateRequested` | `METADATA_UPDATE` Activity for the queued `DirectPaymentProcessed` amount, else `FeeConfig.metadataUpdateFee` |
| `AgentJobSubmitted` | EVMAIAgent | `handleAgentJobSubmitted` | Creates an immutable `AgentJob` record (id = `txHash-logIndex`) |
| `RegenerationRequested` | EVMAIAgent | `handleRegenerationRequested` | Creates an immutable `RegenerationRequest` record (id = `txHash-logIndex`) |

### `isDeleted` Invariant

`Conversation.isDeleted` is **never set to `true`** by any subgraph handler. Soft-delete is handled by the dApp at the CID level — the contract emits a metadata update with a deletion flag encoded in the CID, which the dApp interprets locally. The `isDeleted: false` filter in `sense-ai-dapp` queries is a permanent no-op (always matches). This is intentional by design, not a bug.

## Cross-Repo Context

| Sibling | Relationship |
|---------|-------------|
| `tokenized-ai-agent` | Source of truth for contract events; `abis/` must match compiled artifacts from this repo |
| `sense-ai-dapp` | Consumes this subgraph's GraphQL API for all read queries; writes go directly to contracts |
| `sense-contracts` / `able-contracts` | The fee token (`SenseToken` for SenseAI; `AbleToken` is the other token the escrow supports). No token events are indexed: fees and payments are read from the escrow's events |

### ABI Sync

ABIs in `abis/` are copied from `tokenized-ai-agent/artifacts/contracts/`. When contracts change:

```bash
# In tokenized-ai-agent root
bun run compile

# Copy updated ABIs here
cp artifacts/contracts/EVMAIAgent.sol/EVMAIAgent.json ../sense-ai-subgraph/abis/
cp artifacts/contracts/EVMAIAgentEscrow.sol/EVMAIAgentEscrow.json ../sense-ai-subgraph/abis/

# Then regenerate
bun run prepare:testnet && bun run codegen && bun run build
```

**ABI status:**
- `abis/EVMAIAgent.json` and `abis/EVMAIAgentEscrow.json` carry every event the current `tokenized-ai-agent` contracts declare. To check, compile there and compare the `abi` arrays of its `artifacts/contracts/EVMAIAgent.sol/EVMAIAgent.json` and `EVMAIAgentEscrow.sol/EVMAIAgentEscrow.json` with these files.
- Events in the ABIs that no handler indexes: `PromptRefunded` (agent), `RefundRecordFailed` and `RefundRecordRetried` (escrow). The OpenZeppelin housekeeping events (`Initialized`, `Upgraded`, `OwnershipTransferStarted`, `OwnershipTransferred`, `RoleAdminChanged`, on both contracts where they exist) are not indexed on purpose. Compare the event list in `subgraph.template.yaml` with the ABIs to recompute this.
- Base Sepolia and Base mainnet each get a fresh pair deployed from the current contracts, so every event in these ABIs is the one the pair emits. On a fresh pair the first oracle's `RoleGranted` comes from the agent's `initialize`, and the four fee events and `TreasuryUpdated` from the escrow's, so `Oracle` and `FeeConfig` are filled from the pair's first block. The encryption key appears only after an oracle publishes it with `setOracleEncryptionKey`, and is null again once that oracle loses its role.

Stale ABIs will cause mismatched event fingerprints and silent indexing failures.

### Deployed Addresses

The addresses of each network's pair are in `config/base-testnet.json` and `config/base-mainnet.json`, filled on its deploy day (Base mainnet: 2026-12-29). Each config's `startBlock` must be ≤ the block the proxy contracts were first deployed at.

### dApp Polling Pattern

`sense-ai-dapp` uses TanStack Query to poll this subgraph. Key queries:
- `GET_USER_UPDATES_QUERY` — polls `promptRequests(where: { isAnswered: false })` to detect new answers
- `GET_RECENT_ACTIVITY_QUERY` — queries the `Activity` entity for spending history

The `Activity.amount` field is in wei: negative for costs, positive for money returned to the user. A `REFUND` row and a `CANCEL_RETURN` row are both positive; a `CANCEL_RETURN` is the escrowed amount a cancel released (its fee, shown by the `CANCEL` row, and what was sent back), not a refund.

## Local E2E Deployment (Fresh Hardhat)

This section describes the orchestrator's workflow for deploying the subgraph against a freshly deployed Hardhat network.

### Prerequisites
- Hardhat node running on `localhost:8545` with EVMAIAgent and EVMAIAgentEscrow contracts deployed
- Contract addresses and deployment block height known

### Orchestration Steps

```bash
# 1. In sense-ai-subgraph root, regenerate config with deployed addresses
EVMAI_AGENT_ADDRESS=0x<deployed-agent> EVMAI_AGENT_ESCROW_ADDRESS=0x<deployed-escrow> START_BLOCK=<block> bun run config:localnet

# 2. Bring up the Graph node stack (postgres, ipfs, graph-node)
docker-compose up -d

# 3. Prepare + codegen + build (static validation — no live node needed yet)
bun run prepare:localnet && bun run codegen && bun run build

# 4. Create the subgraph on the local Graph node
bun run create-local

# 5. Deploy the subgraph to the local Graph node
bun run deploy-local
```

### Expected Results

- Graph node logs (visible via `docker-compose logs graph-node -f`) should show indexing progress
- GraphQL endpoint available at `http://localhost:8000/subgraphs/name/sense-ai`
- dApp can query the subgraph using:
  ```graphql
  {
    conversations(first: 10) { id user conversationId }
    promptRequests(where: { isAnswered: false }) { id isAnswered }
  }
  ```

### Host-Container Networking

The graph-node container reaches the host Hardhat node via `host.docker.internal:8545` (configured in `docker-compose.yml`). This works on macOS and Windows with Docker Desktop.

**Linux users:** Must replace `host.docker.internal` with the host machine's IP or use `--network host` (trade-off: less isolation).

## Key Notes

- `deploy:testnet` / `deploy:mainnet` run `scripts/deploy-guard.js` first: both need `SUBGRAPH_VERSION=vX.Y.Z` (passed as `--version-label`, so `graph deploy` never prompts); mainnet additionally refuses while `config/base-mainnet.json` holds placeholders or an address not in its checksummed form, and unless `DEPLOY_MAINNET_CONFIRMED=1` is exported — the `sense-ai` slug is production
- Local Graph node must be running (docker-compose) for `deploy-local`
- `config/*.json` + `subgraph.template.yaml` (mustache) is the only source of addresses and start blocks; there is deliberately no `networks.json` (it was a second copy that drifted)
- `generated/` and `build/` are output directories — never edit manually
- `createActivity()` is intentionally duplicated in both `evmai-agent.ts` and `evmai-agent-escrow.ts` — AssemblyScript's module system in The Graph does not allow cross-file shared helpers

## MCP Tools

Tradable ClickUp MCP is available in this project for task management.
