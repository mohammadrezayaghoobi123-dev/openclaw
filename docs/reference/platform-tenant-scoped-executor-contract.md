---
summary: "Contract for tenant-scoped OpenClaw execution admitted by the Master Brain platform."
read_when:
  - Integrating OpenClaw with Platform Task Admission
  - Reviewing remote Task execution, lease ownership, or tenant isolation
title: "Platform tenant-scoped executor contract"
---

# Platform tenant-scoped executor contract

## Status and scope

This document defines the Model A contract: OpenClaw may execute a platform-owned Task only when a trusted host adapter has verified the platform's signed start permit and established a live, fenced lease authority. It is an integration contract, not evidence that the cross-repository adapter is already implemented.

The contract preserves OpenClaw's existing Agent Run Admission as the sole owner of local run authority. It does not create a second generic admission system and does not turn audit provenance into authorization.

No production, Gateway live state, user configuration, or deployed Scheduler is changed by this contract.

## Authority ownership

| Responsibility | Sole owner | OpenClaw responsibility |
| --- | --- | --- |
| Tenant and project membership | Master Brain TenantDirectory | Consume verified scope; never infer membership |
| Task creation and idempotency | Platform Admission Authority / Orchestrator Ledger | Never create or re-admit a platform Task |
| Task status, attempt, lease generation and settlement | Orchestrator Ledger | Consume lease facts; settle only with current fencing generation |
| Signed start permit | Platform Admission Authority | Verify signature, issuer, audience, scope, time and digest claims through the trusted adapter |
| Local run lifecycle and tool execution | OpenClaw Agent Run Admission | Bind platform authority to the existing admitted-run lifecycle |
| Audit provenance | OpenClaw audit owner | Record bounded metadata only; audit rows never authorize execution |

There is one authority owner per decision. MCP Hub is a transport/contract adapter, not an authority owner. OpenClaw is an Executor, not a second Scheduler or Ledger.

## Execution classes

Every run is explicitly one of:

- `LOCAL`: user/operator initiated under OpenClaw's existing local authority model. It has no platform Task identity and cannot be relabelled as a platform Task by request payload fields.
- `PLATFORM_TASK`: admitted by the trusted platform adapter from a Ledger-backed start permit. It must carry tenant, project, task, attempt and lease-fencing identity.
- No implicit third mode exists. Missing, malformed, expired, unverifiable or mismatched platform evidence is rejected; it never falls back to LOCAL.

A public Gateway/API/plugin request cannot create `PLATFORM_TASK` authority by supplying JSON fields, headers, an audit envelope, an execution identity token, or a Task ID.

## Versioned start-permit contract

The platform adapter accepts a signed permit only after signature verification against a configured, pinned issuer key set. The exact wire encoding and algorithm identifiers are owned by the platform contract and must be versioned there; OpenClaw must not guess or silently negotiate algorithms.

The verified claims are:

| Claim | Requirement |
| --- | --- |
| `contractVersion` | Exact supported version; unknown versions fail closed |
| `issuer` | Exact configured Platform Admission Authority |
| `audience` | Exact OpenClaw Executor identity |
| `executionClass` | Literal `PLATFORM_TASK` |
| `tenantId`, `projectId` | Canonical opaque identifiers; both required |
| `taskId` | Immutable Ledger Task identity |
| `attempt` | Positive bounded integer |
| `leaseGeneration` | Monotonic fencing generation for this Task |
| `leaseTokenDigest` | Digest only; raw lease token is not persisted or logged |
| `idempotencyKeyDigest` | Digest matching the Ledger's immutable idempotency identity |
| `inputHash` | Digest of the canonical Task input |
| `issuedAt`, `notBefore`, `expiresAt` | Bounded timestamps; expiry and clock skew policy are explicit |
| `permitId` | Unique replay identifier |
| `capabilitySet` | Narrow allowlisted execution capabilities, not wildcard grants |

The signed permit is necessary but not sufficient. Before run admission, the trusted adapter must reconcile the permit against the authoritative Ledger and confirm the Task is still claimable by this Executor, the lease generation is current, and tenant/project/task/input/idempotency identities all match.

A valid signature, stored token, identifier, or unexpired timestamp alone is never authorization.

## Lease and fencing lifecycle

1. **Verify:** validate signature, issuer, audience, version, time bounds, claim schema, tenant/project scope and input digests.
2. **Reconcile:** perform an online Ledger check before any model/tool work. Offline or cached-only admission is forbidden.
3. **Bind:** create a host-only, non-serializable platform authority handle and attach it to the existing OpenClaw prepared run. Public ingress cannot manufacture or clone this handle.
4. **Admit once:** call the existing Agent Run Admission once. Retries and model fallbacks reuse the same admitted context and Task attempt; they do not mint new platform authority.
5. **Maintain:** a trusted lease controller renews the lease before its safety margin. It publishes current authority locally and aborts the run if renewal fails beyond the bounded grace period, the Ledger revokes the lease, or the generation is superseded.
6. **Fence:** every write-capable tool/side-effect boundary checks the current admitted-run authority and abort signal. A lost or superseded lease prevents new side effects. Work already in progress may finish only where the existing OpenClaw cancellation contract permits; it cannot settle as current.
7. **Settle:** completion/failure/unknown is submitted with Task ID, attempt and lease generation. The Ledger atomically rejects stale generations. OpenClaw never marks the Ledger Task complete from local process state alone.
8. **Close:** on terminal outcome, error, cancellation, timeout, Gateway shutdown or lease loss, close the existing admitted context, stop renewals, and release local resources. Lease release/settlement is idempotent and fenced.

The lease controller must not hold an unbounded process-local lock, create an independent Task queue, or retry a Task creation operation after an ambiguous commit.

## UNKNOWN and ambiguous outcomes

- A timeout after a start or settlement request is `UNKNOWN`, not failure and not success.
- OpenClaw must not start a second Task attempt, mint a replacement permit, or repeat a non-idempotent side effect to resolve uncertainty.
- The Ledger is reconciled read-only using the exact tenant/project/task/attempt/lease-generation/idempotency/input scope.
- Only positive, identity-matched Ledger evidence resolves a committed result. Missing, stale, conflicting or unavailable evidence remains UNKNOWN and quarantined.
- An UNKNOWN run cannot be automatically re-queued as a fresh platform Task.

## Data minimization and tenant isolation

- Tenant/project/task/attempt identifiers may appear in bounded audit metadata only where the audit schema explicitly allows them.
- Never record raw permits, signatures, bearer tokens, raw lease tokens, prompt/message content, tool arguments/results, or full Task input in audit logs.
- Every Ledger operation and audit projection is scoped by tenant and project. A mismatched scope is a hard denial, not a filter fallback.
- No cross-tenant cache, in-flight request, lease-renewal task, or result projection may be shared. Cache identity includes tenant, project, task attempt and credential/issuer scope.
- Tenant identifiers supplied by a model, prompt, plugin or public request are untrusted hints, never identity proof.

## Threat model and mandatory controls

| Threat | Required control | Fail-closed result |
| --- | --- | --- |
| Forged Task/tenant fields | Host-only verified permit handle; public ingress strips authority fields | Reject before run admission |
| Cross-tenant confused deputy | Exact scope equality at permit, Ledger and tool boundary | Reject; no fallback scope |
| Permit replay | Unique permit ID plus Ledger claim state and idempotency identity | Reject duplicate/stale claim |
| Lease expiry/revocation | Renewal controller, local abort and monotonic fencing generation | Stop new side effects; stale settlement rejected |
| Stale worker after reassignment | Ledger generation check at every write/settlement | Reject stale generation |
| Ambiguous start/commit | UNKNOWN quarantine and read-only reconciliation | No second Task creation |
| Executor crash/restart | New process must reacquire a current permit/lease from Ledger | No replay from local cached token |
| Clock skew | Explicit bounded skew and online Ledger time/lease checks | Reject outside policy |
| Capability escalation | Narrow allowlisted capability set bound into signed claims | Reject unknown/wildcard capability |
| Audit record mistaken for authority | Separate authorization handle from audit evidence | Audit data cannot admit a run |

## OpenClaw integration boundary

The adapter must integrate at the host-owned command/run preparation boundary, before model execution, and pass its current-authority assertion through the existing `assertSourceCurrent` / admitted-run lifecycle. It must not bypass or duplicate:

- `prepareAgentRunAdmission`
- `AdmittedRunContext` lifecycle and close semantics
- existing host-owned ingress sanitization
- delegated authority and source-current assertions
- existing audit identity capture (which remains metadata/provenance only)

The adapter's authority handle is an in-process capability backed by a verified permit and a live lease controller. It must be non-serializable, non-forgeable through public options, bound to one operational run instance, and invalid after close or lease loss.

No change to the generic audit envelope is authorized merely to carry platform Task claims. If a durable audit projection is needed, it must be a separate bounded metadata contract with an explicit retention/privacy review.

## Required hostile tests

1. LOCAL runs continue to work and cannot be upgraded by forged platform fields.
2. PLATFORM_TASK without a host-issued handle is rejected before model invocation.
3. Public Gateway/API/plugin ingress cannot construct or preserve the host-only handle.
4. Valid signature with wrong issuer or audience is rejected.
5. Expired, not-yet-valid, unknown-version and malformed permits are rejected.
6. Tenant, project, Task, attempt, input hash or idempotency digest mismatch is rejected.
7. Signature-valid but Ledger-revoked/stale lease is rejected.
8. Two concurrent claims for one Task cannot both acquire the same current generation.
9. Lease renewal failure aborts before the next write-capable tool action.
10. Lease generation N cannot settle after generation N+1 is issued.
11. Retries/model fallbacks reuse one admitted context and never mint a second Task/permit.
12. Ambiguous start/settlement remains UNKNOWN; no automatic Task re-creation.
13. Gateway restart cannot reuse a process-local permit handle.
14. Tenant A cannot read, renew, settle, or inspect Tenant B's Task.
15. Audit disabled/enabled does not change authorization behavior.
16. Audit records contain no raw permit, token, prompt, tool payload or Task input.
17. Terminal, cancellation, shutdown and lease-loss paths close the run and stop renewal.
18. Duplicate settlement is idempotent only for the same Task attempt and lease generation.

## Implementation gates

This contract is not ready for runtime implementation until the platform repositories publish and test the exact permit schema, signing algorithm/key rotation contract, Ledger claim/renew/reconcile/settle API, lease timing bounds, capability vocabulary and failure semantics.

Implementation must then proceed as one owner-led cutover with a failing production-boundary test first, focused implementation, consumer tests, typecheck/lint/format, full relevant CI and independent hostile review. A documentation-only contract does not prove runtime enforcement.

## Explicit non-goals

- No second Task queue or scheduler inside OpenClaw.
- No direct database access from OpenClaw to the platform Ledger.
- No audit-based authorization.
- No local/offline fallback for platform Task execution.
- No changes to LOCAL execution behavior.
- No automatic retry of UNKNOWN.
- No production configuration, live Gateway, release or deployment changes.
