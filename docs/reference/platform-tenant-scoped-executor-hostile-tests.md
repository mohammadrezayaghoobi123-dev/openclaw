# Platform Tenant-Scoped Executor — Hostile Test Plan

**Contract:** [Platform tenant-scoped executor contract](/reference/platform-tenant-scoped-executor-contract)

**Execution policy:** branch-only. No merge, deploy, release, live Gateway mutation, or production configuration change.

## Test layers

| Layer | Owner | Required proof |
| --- | --- | --- |
| Permit parsing and cryptographic verification | Platform adapter | Valid/invalid signature, issuer, audience, version, time, claim bounds |
| Ledger claim/renew/reconcile/settle | Orchestrator Ledger | Atomic uniqueness, current generation, replay, UNKNOWN |
| Host-only capability construction | OpenClaw adapter | Public ingress cannot forge or clone authority |
| Agent Run Admission binding | OpenClaw agents | One context per run; current-source assertion; close on every terminal path |
| Side-effect fencing | OpenClaw tool execution boundary | No new write after lease loss or generation change |
| Tenant isolation | Backend + Ledger + OpenClaw | Cross-tenant reads/writes/renewals/settlements denied |
| End-to-end | Four repositories | One Task is admitted, executed once, fenced, settled and independently reconciled |

## Required deterministic adversarial cases

| ID | Adversarial case | Expected result |
| --- | --- | --- |
| PTE-001 | Public request injects tenant/task/lease fields | Ignored as authority; reject PLATFORM_TASK without host handle |
| PTE-002 | Forged host handle object or prototype | Rejected; only module-issued WeakSet/opaque capability accepted |
| PTE-003 | Correct signature, wrong audience | Reject before run admission |
| PTE-004 | Correct signature, wrong tenant/project | Reject before model/tool execution |
| PTE-005 | Expired permit or excessive clock skew | Reject |
| PTE-006 | Revoked permit/current lease generation mismatch | Reject |
| PTE-007 | Concurrent duplicate Task claim | Exactly one current lease generation |
| PTE-008 | Lease renewal misses deadline | Abort before next write-capable tool call |
| PTE-009 | Lease N settles after lease N+1 | Ledger rejects stale settlement |
| PTE-010 | Retry/model fallback | Same admitted context and Task attempt |
| PTE-011 | Ambiguous start response | UNKNOWN; no second Task creation |
| PTE-012 | Restart with stale in-memory capability | Capability unavailable; online re-admission required |
| PTE-013 | Tenant A queries Tenant B Task | Denied with no existence leakage |
| PTE-014 | Audit enabled vs disabled | Identical authorization decision |
| PTE-015 | Audit payload inspection | No secrets, prompt, tool payload or raw permit |
| PTE-016 | Cancellation/shutdown/lease loss | Authority closes; renewal stops; no stale settlement |
| PTE-017 | Duplicate same-generation settlement | Idempotent |
| PTE-018 | Duplicate different-generation settlement | Rejected |
| PTE-019 | UNKNOWN Ledger lookup unavailable | UNKNOWN remains unresolved and quarantined |
| PTE-020 | Signed permit has unknown capability | Reject; no wildcard interpretation |

## Evidence requirements

- Every test must run at the owning boundary, not against a wrapper that bypasses it.
- At least one test must prove the original vulnerable path fails on the unmodified base.
- Race tests must coordinate concurrent operations deterministically and assert the resulting Ledger state.
- A failed setup is not a product failure; report it as an unverified test.
- CI evidence is tied to exact head SHA. A prior-head green run cannot prove a later edit.
- The implementation is not complete until each test is mapped to a concrete test file and run result.
