---
summary: "Contract for tenant-scoped OpenClaw execution admitted by the Master Brain platform."
read_when:
  - Integrating OpenClaw with Platform Task Admission
  - Reviewing remote Task execution, lease ownership, or tenant isolation
title: "Platform tenant-scoped executor contract"
---

# Platform tenant-scoped executor contract

## Status and scope

This document defines the Model A contract: OpenClaw may execute a platform-owned Task only after the Orchestrator Ledger has verified and consumed the TenantDirectory-signed start permit, committed the lease, and returned a scope-matched claim receipt through the authenticated Executor Gateway. OpenClaw then establishes a live, fenced lease authority. It is an integration contract, not evidence that the cross-repository adapter is already implemented.

The contract preserves OpenClaw's existing Agent Run Admission as the sole owner of local run authority. It does not create a second generic admission system and does not turn audit provenance into authorization.

No production, Gateway live state, user configuration, or deployed Scheduler is changed by this contract.

## Authority ownership

| Responsibility | Sole owner | OpenClaw responsibility |
| --- | --- | --- |
| Tenant and project membership | Master Brain TenantDirectory | Consume verified scope; never infer membership |
| Task creation and idempotency | Platform Admission Authority / Orchestrator Ledger | Never create or re-admit a platform Task |
| Task status, attempt, lease generation and settlement | Orchestrator Ledger | Consume lease facts; settle only with current fencing generation |
| Signed start permit | TenantDirectory issues; Orchestrator Ledger verifies and consumes | Never receive or forward the raw permit; accept only the resulting Ledger claim receipt from the authenticated Executor Gateway |
| Local run lifecycle and tool execution | OpenClaw Agent Run Admission | Bind platform authority to the existing admitted-run lifecycle |
| Audit provenance | OpenClaw audit owner | Record bounded metadata only; audit rows never authorize execution |

There is one authority owner per decision. The current Master-Brain-MCP-Hub is a Brain memory adapter, not the Executor Gateway or Ledger transport. OpenClaw is an Executor, not a second Scheduler or Ledger.

## Execution classes

Every run is explicitly one of:

- `LOCAL`: user/operator initiated under OpenClaw's existing local authority model. It has no platform Task identity and cannot be relabelled as a platform Task by request payload fields.
- `PLATFORM_TASK`: admitted by the trusted platform adapter from a Ledger-backed start permit. It must carry tenant, project, task, attempt and lease-fencing identity.
- No implicit third mode exists. Missing, malformed, expired, unverifiable or mismatched platform evidence is rejected; it never falls back to LOCAL.

A public Gateway/API/plugin request cannot create `PLATFORM_TASK` authority by supplying JSON fields, headers, an audit envelope, an execution identity token, or a Task ID.

## Ledger claim-receipt contract

The OpenClaw adapter does not connect directly to the Ledger and does not accept or verify the TenantDirectory permit. The current Chat-gpt Worker exposes a dedicated bearer-authenticated Executor Gateway at POST /v1/executor/*; the Gateway maps a per-worker credential to workerId, mints the short-lived Ledger worker assertion server-side, and calls the Ledger Durable Object. The existing MCP shared bearer and MCP task_submit tool are separate and must not be reused as Executor identity.

The TenantDirectory-to-Ledger esp1 claims are verified and consumed by the Ledger, not by OpenClaw. The OpenClaw adapter receives the following Ledger claim receipt over HTTPS from the Executor Gateway:

| Claim | Requirement |
| --- | --- |
| `claimOperationId` | Exact caller-generated logical claim operation ID |
| `workerId` / `executorId` | Executor identity derived from the Gateway credential map; never selected by request body |
| `tenantId`, `projectId`, `taskId` | Exact canonical Ledger scope |
| `leaseGeneration` | Monotonic fencing generation returned by the committed Ledger Lease |
| `leaseUntil` | Ledger-authoritative expiry time; not inferred from local wall clock |
| `startReservationId` | Committed reservation identity |
| `executionPermitJti` | JTI of the consumed TenantDirectory permit, for correlation only |
| `task` | Canonical Task projection whose tenant/project/task/executor fields match the claim request; compare the canonical projection digest locally when the caller supplied an expected digest |
| `reconciliationRequired` | Must be false before execution; true means quarantine and reconcile first |


The TenantDirectory signature and the Ledger's atomic claim transaction are the platform's proof of authorized lease creation. The OpenClaw adapter must authenticate the Executor Gateway HTTPS endpoint, ensure the claim receipt matches the exact request and Task payload, and confirm the lease is still current through the Gateway's lease-renewal protocol before model/tool work. A Directory signature, stored token, identifier, or unexpired timestamp alone is never authorization.

## Executor Gateway interface

The platform candidate exposes these bearer-authenticated HTTPS endpoints, separate from the MCP JSON-RPC endpoint:

- POST /v1/executor/claim
- POST /v1/executor/renew
- POST /v1/executor/release
- POST /v1/executor/state (single-use auth assertion consumed; no Task/Lease/Outbox business-state mutation)
- POST /v1/executor/transition

OpenClaw uses Authorization: Bearer oec1.<kid>.<secret>. The secret is unique per Executor and must be held only in the OpenClaw host secret store. The Gateway's OPENCLAW_EXECUTOR_CREDENTIALS config stores only a SHA-256 digest and a workerId mapping, with active, drain_only or revoked status. The shared MCP bearer is not an Executor credential. The Gateway keeps LEDGER_WORKER_ASSERTION_KEYS server-side and never returns a worker assertion to OpenClaw.

The Gateway has no CORS, accepts bounded JSON only, rate-limits per worker, and fails closed if credential, Ledger binding, assertion keys or rate limiter are missing. A branch-only code guardrail currently limits leaseMs to 1,000–300,000 ms; the actual renewal cadence and safety margin remain staging-tuning work. No live credential has been provisioned and no deployed configuration has been changed.

Executor transitions are deliberately restricted:
- SCHEDULED -> RUNNING.
- RUNNING -> VERIFYING, BLOCKED, FAILED, RETRY_WAIT.
- VERIFYING is a handoff state. The Ledger atomically clears the Executor Lease in the same transaction that persists the transition; the Executor cannot renew or transition after handoff.
- COMPLETED is not an Executor operation. Independent review remains mandatory.

An ambiguous claim response is retried only by sending the exact same claim request with the same claimOperationId. It is not a new Task creation or a new logical claim.

## Lease and fencing lifecycle

1. **Authenticate:** connect to the configured HTTPS Executor Gateway using a per-worker credential stored only in the OpenClaw host secret store; public Gateway/plugin ingress cannot supply or override it.
2. **Claim:** POST /v1/executor/claim with tenant/project/task selectors, leaseMs and claimOperationId. The Gateway maps the credential to workerId, then the Ledger performs its existing TenantDirectory esp1 verification and atomically consumes the permit while writing the Lease generation.
3. **Verify receipt:** accept only a successful Ledger claim receipt returned by the Gateway. Match worker ID, claimOperationId, tenant/project/task, Task projection, start reservation, generation and lease expiry. Reject a receipt marked reconciliationRequired.
4. **Bind:** create a host-only, non-serializable platform authority handle and attach it to the existing OpenClaw prepared run. Public ingress cannot manufacture or clone this handle.
5. **Admit once:** call the existing Agent Run Admission once. Retries and model fallbacks reuse the same admitted context and Task attempt; they do not mint a second Task claim.
6. **Maintain:** a trusted lease controller renews the lease before its safety margin using the same authenticated Executor identity and fencing generation. It publishes current authority locally and aborts the run if renewal fails beyond the bounded grace period, the Ledger revokes the lease, or the generation is superseded.
7. **Fence:** every write-capable tool/side-effect boundary checks the current admitted-run authority and abort signal. A lost or superseded lease prevents new side effects. Work already in progress may finish only where the existing OpenClaw cancellation contract permits; it cannot settle as current.
8. **Settle:** completion/failure/unknown is submitted with Task ID, tenant/project, worker ID and lease generation. The Ledger atomically rejects stale generations. OpenClaw never marks the Ledger Task complete from local process state alone.
9. **Close:** on terminal outcome, error, cancellation, timeout, Gateway shutdown or lease loss, close the existing admitted context, stop renewals, and release local resources. POST /v1/executor/release releases only the exact current lease generation.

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
| Forged Task/tenant fields | Host-only Ledger-verified claim-receipt handle; public ingress strips authority fields | Reject before run admission |
| Cross-tenant confused deputy | Exact scope equality at permit, Ledger and tool boundary | Reject; no fallback scope |
| Permit replay | Unique permit ID plus Ledger claim state and idempotency identity | Reject duplicate/stale claim |
| Lease expiry/revocation | Renewal controller, local abort and monotonic fencing generation | Stop new side effects; stale settlement rejected |
| Stale worker after reassignment | Ledger generation check at every write/settlement | Reject stale generation |
| Ambiguous start/commit | UNKNOWN quarantine and read-only reconciliation | No second Task creation |
| Executor crash/restart | New process must reacquire a current claim receipt/lease through the Executor Gateway | No replay from local cached token |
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

The adapter's authority handle is an in-process capability backed by a Ledger-verified claim receipt and a live lease controller. It must be non-serializable, non-forgeable through public options, bound to one operational run instance, and invalid after close or lease loss.

No change to the generic audit envelope is authorized merely to carry platform Task claims. If a durable audit projection is needed, it must be a separate bounded metadata contract with an explicit retention/privacy review.

## Required hostile tests

1. LOCAL runs continue to work and cannot be upgraded by forged platform fields.
2. PLATFORM_TASK without a host-issued handle is rejected before model invocation.
3. Public Gateway/API/plugin ingress cannot construct or preserve the host-only handle.
4. A Gateway claim receipt with a mismatched worker, tenant, project, Task, lease generation, or reconciliation flag is rejected.
5. Expired, not-yet-valid, unknown-version and malformed permits are rejected.
6. Tenant, project, Task, attempt, input hash or idempotency digest mismatch is rejected.
7. A previously valid claim receipt whose lease has been revoked, expired, or superseded is rejected.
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
18. Duplicate outcome transition is idempotent only for the same Task version and lease generation.
19. Executor cannot transition a Task to COMPLETED; only independent review can approve completion.

## Implementation gates

The platform Gateway and Ledger branch now contain a first implementation slice for claim, renew, release, state read and bounded nonterminal transition. Runtime integration in OpenClaw is still gated on exact Gateway schema compatibility, secure per-worker credential storage/rotation, lease timing measurements, capability-to-tool mapping and end-to-end owner-path tests.

Implementation must then proceed as one owner-led cutover with a failing production-boundary test first, focused implementation, consumer tests, typecheck/lint/format, full relevant CI and independent hostile review. A documentation-only contract does not prove runtime enforcement.

## Explicit non-goals

- No second Task queue or scheduler inside OpenClaw.
- No direct database access from OpenClaw to the platform Ledger.
- No audit-based authorization.
- No local/offline fallback for platform Task execution.
- No changes to LOCAL execution behavior.
- No new claimOperationId or second Task creation while the original claim outcome is UNKNOWN; only exact idempotent claim replay is permitted.
- No production configuration, live Gateway, release or deployment changes.
