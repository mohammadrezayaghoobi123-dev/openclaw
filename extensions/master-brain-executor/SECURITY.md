# Master Brain Executor Security Contract

## Authority separation

| Capability | Authority owner |
|---|---|
| Human identity and membership | Master Brain identity/TenantDirectory |
| Executor machine identity | Scheduler server-side per-executor credential registry |
| Task admission | Platform Admission Authority |
| Task assignment and Lease | OrchestratorLedger |
| Local run admission and tool policy | OpenClaw host |
| Task execution | OpenClaw Executor |
| Acceptance and completion | Independent reviewer/owner |
| Evidence reconciliation | Trusted independent Ledger/Backend path |

The OpenClaw plugin cannot mint or extend a Ledger Lease, change its Tenant/Project scope, change Task ownership, or complete a Task.

## Credential handling

- Raw executor bearer token is read from one process environment variable.
- The plugin retains the token only in memory for HTTPS requests.
- The token is not persisted in plugin state, task evidence, logs, or error messages.
- The Scheduler stores only the SHA-256 token digest and immutable scope mapping.
- Ledger worker assertion keys and assertions remain inside the Scheduler Worker.
- The shared MCP bearer token is not an Executor credential.
- Token generation and Cloudflare secret provisioning are operator-controlled and are not performed by this source change.

## Tenant and workspace isolation

V1 supports exactly one Tenant and one Project per OpenClaw Gateway instance. The Gateway state directory and default Agent workspace must not be shared with another Tenant/Project. A deployment that shares session history or workspace content across scopes violates this contract and must not enable the plugin.

The task session key is deterministically bound to Executor, Tenant, Project, Task ID, and Lease generation. A new Lease generation receives a new session key.

## Execution and replay

- Claim operation IDs are persisted before network calls and reused after transport uncertainty.
- The plugin allows at most one active Task per configured Executor.
- The host's existing run admission is used through the public Plugin SDK; no private OpenClaw run-owner imports are permitted.
- A deterministic run idempotency key binds the Task and Lease generation.
- A successful execution produces evidence for `VERIFYING`, never `COMPLETED`.
- The Ledger retains the Lease row through the `VERIFYING` handoff to prevent automatic re-admission.
- A stale Lease generation cannot mutate Task state because the Ledger checks it on every transition.

## UNKNOWN semantics

UNKNOWN is a quarantine state, not a retry state. It is persisted when:
- Claim acknowledgement is ambiguous.
- Lease renewal cannot be confirmed.
- OpenClaw run admission or terminal outcome is uncertain.
- Gateway shutdown interrupts an active execution.
- Finalization acknowledgement is ambiguous and cannot be safely replayed.

The plugin does not create another Task run, release an uncertain Lease, or report success from UNKNOWN. Independent reconciliation is required.

## Prompt and tool policy

Task title and description are untrusted input. The extension adds a system-owned scope policy, uses the configured Agent's existing tool surface, and does not accept tool permissions from the Task payload. The default workspace must be dedicated to the configured Tenant/Project.

## Residual risks and release gates

- The Scheduler API requires Cloudflare edge rate limiting before external exposure; no durable per-credential rate limiter is included in v1.
- The credential registry is configuration-owned; a full TenantDirectory-managed executor key lifecycle remains a future contract.
- OpenClaw's repository Actions were disabled at the last baseline check. Source tests must be run on an enabled CI path or equivalent trusted runner before this extension is considered verified.
- Staging must test lost claim responses, duplicate claim IDs, expired Lease, run restart, VERIFYING re-admission prevention, and reviewer handoff.
- No production configuration, secret, installation, or deployment is included.
