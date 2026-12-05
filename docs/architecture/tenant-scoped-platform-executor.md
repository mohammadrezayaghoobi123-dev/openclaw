# Tenant-Scoped Platform Task Executor

## Status

Proposed implementation boundary in PR #6. This document describes the host-side execution capability and the contract required from a future authenticated Ledger adapter. It does not claim that OpenClaw is already connected to a deployed Ledger.

## Decision

A Platform Task execution is tenant-scoped from admission through terminal settlement. OpenClaw does not own Tenant membership, Task admission, Lease issuance, or Lease generation. The Orchestrator Ledger remains the authority for Task and Lease state; the Tenant Directory remains the authority for membership and policy; OpenClaw is an executor of a bounded, already-admitted Task.

The executor must not infer authority from a Task payload, a model-produced tool argument, an MCP request body, an environment variable supplied by an untrusted caller, or an audit record.

## Authority flow

1. An authenticated host adapter requests a Task claim from the Orchestrator Ledger using its authenticated executor identity and the tenant/project scope selected by host policy.
2. The Ledger verifies the Tenant Directory-signed Execution Start Permit, checks the exact Task and Admission Receipt snapshot, and atomically consumes the permit JTI and reservation while writing the Lease generation.
3. The host adapter constructs `PlatformTaskExecutionAuthoritySource` from that authenticated Ledger response and its locally maintained Lease-renewal state. The adapter, not the Task caller, owns `assertCurrent`, `readCurrentLease`, and the revocation signal.
4. The Ledger claim response includes the immutable Admission Receipt; same-operation claim replay returns the same receipt. The host adapter maps that receipt and the current Lease into the source contract.
5. `createPlatformTaskExecutionAuthority` validates the immutable scope and verifies that the current Lease snapshot agrees before issuing a one-run host capability.
6. `preparePlatformTaskRunAdmission` enters the existing OpenClaw admitted-run lifecycle. The same context is reused across runtime fallback. Every source check verifies the current Lease snapshot.
7. On terminal completion, error, cancellation, or unsupported recovery, the existing run owner closes prepared admission; the platform capability is closed with it.

## Scope contract

The immutable scope is:

- `tenantId`
- `projectId`
- `taskId`
- `executorId` (must identify the Ledger worker/executor that owns the claim)
- `taskVersion`
- `taskState` (`SCHEDULED`, `RUNNING`, or `VERIFYING`)
- `leaseGeneration`
- `startReservationId`
- `executionPermitJti`
- `claimOperationId`
- The full immutable `admissionReceipt` returned by Ledger, containing `admissionId`, `jti`, `principalId`, `action`, `resourceDigest`, `taskDigest`, `idempotencyKeyDigest`, `inputHash`, `membershipId`, `membershipVersion`, `policyScopeEpoch`, `policyRuleVersion`, `policyRuleResourceDigest`, `policyDecisionId`, `issuedAt`, `expiresAt`, `keyId`, `grantDigest`, `signerKeysetVersion`, and `createdAt` (all receipt timestamps are Unix epoch milliseconds)

The live Lease snapshot adds `leaseUntil`. Lease renewal may extend `leaseUntil`, but must not silently change tenant, project, Task, executor, Task version, Task state, Lease generation, reservation, permit JTI, or claim operation. A new generation is a new execution authority and requires a new admission.


## Admission Receipt semantics

The Ledger-issued Admission Receipt is proof of policy-governed Task admission, not an execution credential. Its canonical action is exactly `task.create`, matching the Ledger admission test helper and the platform admission signer contract. The OpenClaw adapter must reject any other action, including `task.execute`.

Execution authority is separate: it is established by the authenticated Executor identity, the Ledger-verified Execution Start Permit, and the current tenant/project/Task Lease generation. A valid Admission Receipt alone must never authorize command execution. Claim replay and State read-back must preserve the exact immutable Receipt originally returned by the Ledger.

## Ownership and trust boundary

- Ledger owns Task state, Admission Receipt, Lease, Lease generation, reservation, permit-JTI consumption, and claim idempotency.
- Tenant Directory owns membership, policy decision, policy epoch, and the signing-key metadata used by Ledger.
- The host adapter owns authenticated Ledger transport, renewal scheduling, local current-Lease snapshot, exact Admission Receipt preservation, and abort/revocation propagation.
- OpenClaw owns its run lifecycle and carries the host-issued authority through the existing admitted-run context.
- User input and model output are data only. They cannot create or widen the capability.
- Execution Identity audit capture remains provenance only; it is not authorization.

The current OpenClaw module intentionally does not implement a second Ed25519 verifier or a second Lease database. The Ledger has already verified and atomically consumed the Execution Start Permit before returning a successful claim. The adapter must use the authenticated Ledger client and must not construct this source from untrusted JSON. If the authenticated Ledger client is unavailable, the source cannot be issued and execution fails closed.

## State and failure semantics

| Condition | Required result |
|---|---|
| Missing or malformed scope | Reject authority issuance |
| No current Ledger Lease snapshot | Reject authority issuance |
| Tenant/project/Task/executor mismatch | Refuse execution |
| Task version or state changed | Refuse execution |
| Lease generation changed | Refuse execution; require a new claim |
| Reservation, permit JTI, or claim operation changed | Refuse execution |
| Lease expired | Refuse execution |
| Lease renewal/transport unavailable | Adapter revokes or withholds current Lease; no new work starts |
| Source signal aborted | Refuse new work and propagate cancellation |
| Prepared run closed | Capability becomes unusable |
| Runtime fallback | Reuse the same admitted context and Lease authority |
| Ordinary local/operator run | Existing behavior remains unchanged |

An unknown Ledger outcome is not success and not failure evidence. It must remain quarantined by the caller's reconciliation policy; OpenClaw must not create a replacement Task or acquire a different tenant scope as a fallback.

## Security properties

1. **Tenant isolation:** one run is bound to exactly one tenant and project.
2. **Task isolation:** the Task ID, version, and state are immutable for this admission.
3. **Lease fencing:** only the currently owned Lease generation may execute.
4. **Replay resistance:** the Ledger consumes the Execution Start Permit JTI and reservation atomically with Lease issuance. OpenClaw does not treat the permit token itself as a reusable execution credential.
5. **Authority provenance:** only a host-issued capability object recognized by a module-private issuer set is accepted.
6. **Lifecycle closure:** the capability is tied to the exact admitted-run context and becomes unreadable after that context closes.
7. **Fail-closed behavior:** missing or inconsistent Ledger state never degrades to a local or global executor identity.

## Explicit non-goals of this slice

- No Ledger HTTP/MCP client or network endpoint is added.
- No new public OpenClaw configuration key or secret is introduced.
- No new SQLite table, local Lease store, or migration is introduced.
- No Task claim, Lease renewal, completion, retry, or reconciliation implementation is added here.
- No change is made to ordinary local CLI or user-driven agent runs.
- No Gateway process, user config, live service, or Production resource is modified.

These are separate integration deliverables. They require a pinned cross-repository API contract and authenticated transport implementation before any end-to-end execution claim can be made.

## Verification

Focused tests cover exact scope binding, tenant/project/Task/executor mismatch, Task version and Lease generation changes, reservation and permit-JTI changes, expiry, revocation, Ledger unavailability, fallback reuse, and closure. The repository's PR CI is the required runtime/type/lint proof; a test file existing in the branch is not itself proof that it passed.
