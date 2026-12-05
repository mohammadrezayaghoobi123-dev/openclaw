# Master Brain Tenant-Scoped Executor Implementation Plan

> **For agentic workers:** Use the host's available task-by-task implementation workflow. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an opt-in OpenClaw service that executes only Ledger-claimed tasks for one configured Tenant/Project, using the existing host run-admission boundary and durable plugin state.

**Architecture:** OpenClaw is an executor, never an identity issuer, task scheduler, or Lease authority. A dedicated Scheduler API authenticates a per-executor credential, derives the immutable Tenant/Project/Executor scope server-side, and calls the Ledger with a short-lived worker assertion. The plugin persists claim-operation and run state, claims at most one task at a time, starts work through `api.runtime.subagent.run` with a lease-bound admission assertion, renews the Lease, and moves successful results only to `VERIFYING`; independent review remains a separate authority.

**Tech Stack:** TypeScript ESM, OpenClaw Plugin SDK, plugin-state keyed store v2, Plugin Service v2, Node fetch, Vitest.

## Global Constraints

- Work only on `feature/master-brain-tenant-executor-20261205`, based on OpenClaw `main@2f5bb506ef61ab6e327df88133bfc68d95e0c90a`.
- One plugin instance is bound to exactly one Tenant and one Project. Multi-tenant/multi-project execution in one Gateway process is not supported in v1; deploy separate isolated Gateway instances with separate state directories and credentials.
- The plugin must never accept Tenant ID, Project ID, or Executor ID from task payloads as authority. It uses its immutable local configuration and the server-derived identity returned by the authenticated API.
- No shared MCP bearer token is accepted as executor identity. Use a dedicated per-executor credential supplied through an environment variable; never persist or log its value.
- The Ledger remains authoritative for Task assignment, Start Reservation, Lease generation, JTI consumption, transition fencing, and task state. OpenClaw cannot mint or renew a Lease locally.
- Use the existing OpenClaw Plugin SDK and host run admission. Do not add a competing authority manager or import OpenClaw private internals from the extension.
- The service processes at most one Task concurrently per configured executor instance.
- A successful execution transitions to `VERIFYING`, not `COMPLETED`. Only a separate independent reviewer/owner can approve completion.
- A lost Lease, ambiguous Ledger response, or uncertain run outcome is preserved as `UNKNOWN`; never automatically re-run or mark success.
- A task handed to `VERIFYING` keeps its Lease row until expiry; this prevents the Ledger candidate synchronizer from making it claimable again before independent review.
- No merge, publish, package release, install, deployment, secret provisioning, Gateway configuration mutation, local machine change, or Production operation.

---

## Contract v1

### Executor identity

The Scheduler API credential maps server-side to exactly:

```ts
type ExecutorIdentity = Readonly<{
  keyId: string;
  executorId: string;
  tenantId: string;
  projectId: string;
  status: "active" | "verify_only" | "revoked";
}>;
```

The client never supplies these values in request bodies. `active` may claim/start; `verify_only` may renew, report an already-started result, and release; `revoked` is denied.

### Scheduler API

All endpoints require HTTPS and `Authorization: Bearer <executor-token>`; browser-origin requests are rejected. Request bodies are bounded JSON.

- `POST /executor/v1/claim`: `{ claimOperationId }` → Ledger claim result with Task, Lease generation, Lease expiry, Start Reservation ID, Permit JTI.
- `POST /executor/v1/renew`: `{ taskId, leaseGeneration }` → renewed Lease or a fail-closed refusal.
- `POST /executor/v1/start`: `{ taskId, leaseGeneration, expectedVersion }` → idempotent `SCHEDULED → RUNNING` transition.
- `POST /executor/v1/verify`: `{ taskId, leaseGeneration, expectedVersion, runId, resultDigest, summary, outcome }` → idempotent `RUNNING → VERIFYING` on success or `RUNNING → BLOCKED` on failure. The Ledger Lease is deliberately retained until expiry: releasing it would reinsert a VERIFYING task into the claim-candidate index.

The Scheduler derives all scope from the credential registry, mints Ledger worker assertions internally, and never returns those assertions to OpenClaw.

### OpenClaw run boundary

- Create a task-specific session key containing the configured Tenant, Project, Task ID, and Lease generation.
- Use `api.runtime.subagent.run` with a deterministic idempotency key and `assertCurrent` that rejects an expired/lost Lease before run admission.
- Use the configured Agent's existing tool policy and configured project workspace. The plugin cannot expand the tool surface.
- Persist the claim operation ID before the claim request and reuse it after transport uncertainty.
- Persist Task/Lease/run/finalization state in a bounded plugin-state namespace with reject-new overflow; never silently evict an active claim.
- Heartbeat while waiting. If renewal becomes uncertain, do not report completion, release the Lease, or start a replacement run; retain UNKNOWN for reconciliation.
- After success, store a bounded summary and SHA-256 digest and transition only to `VERIFYING`.
- On execution failure, transition to `BLOCKED` with a bounded error code and evidence; do not auto-retry.

## Threat Model

| Threat | Required control |
|---|---|
| Caller spoofs tenant/project/executor | Scope derived only from server-side credential registry |
| Shared MCP token impersonates a tenant | Dedicated per-executor token; shared MCP bearer rejected |
| Token leaked through logs/config/state | Environment variable only; no token in state, logs, task evidence, or errors |
| Replay of claim after lost response | Persist stable claimOperationId; Ledger returns only exact committed replay |
| Two concurrent runs on one executor | One active task per instance; durable active-state guard |
| Stale executor writes after Lease expiry | Ledger generation fencing on every mutation |
| Start response lost | Idempotent start transition checked against current Task and Lease |
| Verify response lost | Idempotent result digest/run ID; retry exact transition |
| Cross-tenant session/workspace reuse | One Tenant/Project per isolated Gateway instance; scoped session key and workspace |
| Prompt injection in task description | Treat task payload as untrusted data; system-owned scope instructions |
| False success or self-approval | Executor stops at VERIFYING; independent reviewer owns completion |
| Ledger outage or uncertain response | UNKNOWN retained; no automatic Task re-execution |
| State-store capacity exhaustion | Reject-new bounded store; no eviction of active work |

## Task 1: Plugin contract and hostile protocol tests

**Files:**
- Create: `extensions/master-brain-executor/package.json`
- Create: `extensions/master-brain-executor/openclaw.plugin.json`
- Create: `extensions/master-brain-executor/index.ts`
- Create: `extensions/master-brain-executor/src/protocol.ts`
- Test: `extensions/master-brain-executor/src/protocol.test.ts`

**Interfaces:**
- `parseExecutorConfig(input, env)` consumes plugin config and environment; produces immutable one-Tenant/one-Project executor config or a typed refusal.
- `parseClaimResponse(value, expectedScope)` consumes an untrusted Scheduler response; produces a validated claim receipt only if Tenant, Project, Executor, Task and Lease fields match.
- `buildTaskSessionKey(scope, taskId, leaseGeneration)` produces a deterministic per-task session key.
- `buildTaskPrompt(task, scope)` produces bounded instructions that treat Task fields as untrusted content.

- [ ] **Step 1: Add focused failing tests.**

Cover missing credential environment variable, non-HTTPS endpoint, invalid identifiers, scope mismatch, missing Lease generation, expired Lease, mismatched executor, malformed Task, duplicate/empty IDs, and session-key separation across Tenant/Project/Task/Generation.

- [ ] **Step 2: Verify the relevant failure.**

Run: `pnpm test extensions/master-brain-executor/src/protocol.test.ts`

Expected: failures identify the missing parser and scope-binding behavior, not import or setup errors.

- [ ] **Step 3: Implement the minimum protocol.**

Use strict TypeScript types, exact object-key allowlists, bounded strings, no token serialization, and no normalization of untrusted identity into authority. The extension must import only `openclaw/plugin-sdk/*` and its own files.

- [ ] **Step 4: Verify the focused pass.**

Run: `pnpm test extensions/master-brain-executor/src/protocol.test.ts`

Expected: all protocol tests pass.

- [ ] **Step 5: Run the extension boundary check.**

Run: `pnpm lint:extensions:no-src-outside-plugin-sdk && pnpm lint:extensions:no-relative-outside-package`

Expected: no private OpenClaw imports or cross-package relative imports.

- [ ] **Step 6: Commit the passing deliverable.**

```bash
git add extensions/master-brain-executor
git commit -m "feat(master-brain): add tenant-scoped executor protocol"
```

## Task 2: Durable one-task executor service

**Files:**
- Create: `extensions/master-brain-executor/src/executor-service.ts`
- Create: `extensions/master-brain-executor/src/executor-service.test.ts`
- Modify: `extensions/master-brain-executor/index.ts`

**Interfaces:**
- `createExecutorService(deps, config)` consumes Plugin SDK runtime, durable keyed store, and Scheduler API client; produces one lifecycle-bound Plugin Service.
- The service state is one of `IDLE`, `CLAIM_PENDING`, `CLAIMED`, `RUNNING`, `FINALIZATION_PENDING`, or `UNKNOWN`.

- [ ] **Step 1: Add focused failing tests.**

Verify stable claimOperationId across transport failure, one active task maximum, exact replay after restart, deterministic run idempotency key, heartbeat renewal, no new claim while active, VERIFYING-only success, BLOCKED failure, no completion after Lease loss, and UNKNOWN preservation on uncertain run/response.

- [ ] **Step 2: Verify the relevant failure.**

Run: `pnpm test extensions/master-brain-executor/src/executor-service.test.ts`

Expected: failures identify missing state-machine behavior.

- [ ] **Step 3: Implement the service.**

Use `api.runtime.state.openKeyedStoreV2` with a bounded reject-new namespace. Use `api.runtime.subagent.run` and `waitForRun`; do not import private run owners. Persist operation ID before network calls. Heartbeat while waiting. Do not release or transition on UNKNOWN. Keep task concurrency at one.

- [ ] **Step 4: Verify the focused pass.**

Run: `pnpm test extensions/master-brain-executor/src/executor-service.test.ts`

Expected: all state-machine tests pass.

- [ ] **Step 5: Run the full plugin test and type checks.**

Run: `pnpm test extensions/master-brain-executor/ && pnpm check`

Expected: plugin tests pass and repository checks report no new errors.

- [ ] **Step 6: Commit the passing deliverable.**

```bash
git add extensions/master-brain-executor
git commit -m "feat(master-brain): run tenant-scoped Ledger tasks"
```

## Task 3: Operator documentation and install-time safety

**Files:**
- Create: `extensions/master-brain-executor/README.md`
- Create: `extensions/master-brain-executor/SECURITY.md`
- Modify: `extensions/master-brain-executor/openclaw.plugin.json`

- [ ] Document one-Tenant/one-Project per Gateway instance, token environment-variable setup, workspace isolation, tool-policy inheritance, lease/UNKNOWN behavior, and reviewer handoff.
- [ ] Add manifest metadata and startup activation only after config validation.
- [ ] Verify docs and manifest schema with the repository's extension checks.
- [ ] Commit the documentation as a separate reviewable change.

## Unresolved external gates

- The Scheduler API implementation and its exact response schema must be present on the pinned Chat-gpt branch before the plugin can be considered integrated.
- The `PLATFORM_EXECUTOR_CLIENTS` registry and per-executor credential must be provisioned by an authorized operator; this plan does not create secrets.
- The connected OpenClaw fork has Actions disabled. No exact-head CI evidence can be claimed until an authorized CI path is enabled or an equivalent test run is provided.
- No plugin installation, local config change, secret provisioning, merge, or deployment is included.
