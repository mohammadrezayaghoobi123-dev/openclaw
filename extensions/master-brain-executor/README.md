# Master Brain Tenant-Scoped Executor

This is an opt-in OpenClaw Plugin Service that polls the Master Brain Scheduler API and executes Ledger-claimed Tasks for exactly one configured Tenant and Project.

## Status

Source implementation only. This extension has not been installed, configured, or run against a live Scheduler. The matching Scheduler API is being developed on the separate Chat-gpt branch `feature/tenant-scoped-executor-api-20261205`. Do not enable this plugin until both exact branch heads pass their tests and a Staging contract test succeeds.

## Security model

- OpenClaw is an Executor, not an identity issuer, scheduler, Lease authority, or reviewer.
- The Scheduler API credential maps server-side to one `executorId`, `tenantId`, and `projectId`.
- OpenClaw never sends Tenant/Project/Executor identity as request authority; the Scheduler derives scope from the credential registry.
- Ledger owns Task assignment, Start Reservation, Lease generation, JTI consumption, transition fencing, and task state.
- One Gateway instance, state directory, and default Agent workspace must be dedicated to one Tenant/Project. For another scope, use another isolated Gateway instance and credential. Multi-scope execution inside one Gateway process is not supported by v1.
- The service processes one Task at a time.
- The Agent uses its existing configured tool policy; the extension does not add tools or broaden permissions.
- Successful work is moved only to `VERIFYING`. Independent review/owner authority is required for `COMPLETED`.
- Failed work is moved to `BLOCKED`. It is not automatically retried.
- Uncertain claims, Lease renewal, run results, or Gateway shutdown are preserved as `UNKNOWN`; no automatic re-execution occurs.

## Configuration

Configure the plugin only after the Scheduler API is available in Staging. Example shape (values are placeholders):

```json
{
  "enabled": true,
  "endpoint": "https://scheduler.example.invalid",
  "executorId": "openclaw-executor-01",
  "tenantId": "tenant-01",
  "projectId": "project-01",
  "tokenEnv": "MASTER_BRAIN_EXECUTOR_TOKEN",
  "agentId": "main",
  "pollIntervalMs": 30000,
  "heartbeatIntervalMs": 20000,
  "maxTaskDurationMs": 1800000
}
```

Set the raw bearer token only in the dedicated Gateway process environment variable named by `tokenEnv`. Never place the token in this JSON configuration.

## Lifecycle

1. Persist a stable `claimOperationId` before requesting a claim.
2. Ask the Scheduler to claim one assigned Task.
3. Validate the returned Task, Tenant, Project, Executor, Lease generation, expiry, Start Reservation, and Permit JTI.
4. Ask the Scheduler to perform the Ledger-fenced `SCHEDULED → RUNNING` transition.
5. Create a deterministic task-specific session and run through `api.runtime.subagent.run`, with a Lease-bound `assertCurrent` admission guard.
6. Renew the Lease while the run is pending.
7. On success, submit a bounded digest and sanitized summary; the Scheduler transitions the Task to `VERIFYING`.
8. On a known execution failure, the Scheduler transitions it to `BLOCKED`.
9. On uncertainty, retain the active state as `UNKNOWN` and stop claiming work.

The Ledger Lease is deliberately retained after `VERIFYING` until expiry. Releasing it would allow the Ledger claim-candidate synchronizer to make a verification-pending Task claimable again before independent review.

## Required verification

Run the focused tests and repository checks from the OpenClaw repository root:

```bash
pnpm test extensions/master-brain-executor/src/protocol.test.ts
pnpm test extensions/master-brain-executor/src/executor-service.test.ts
pnpm lint:extensions:no-src-outside-plugin-sdk
pnpm lint:extensions:no-relative-outside-package
pnpm check
```

Then test the exact Scheduler API branch against an isolated Staging Ledger and a dedicated test Executor credential. No merge or deployment is implied by these instructions.
