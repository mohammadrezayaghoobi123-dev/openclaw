import { describe, expect, it } from "vitest";
import {
  buildExecutorSystemPrompt,
  buildRunIdempotencyKey,
  buildTaskPrompt,
  buildTaskSessionKey,
  parseClaimResponse,
  parseExecutorConfig,
  sanitizeExecutionSummary,
  type ExecutorScope,
} from "./protocol.js";

const scope: ExecutorScope = {
  executorId: "openclaw-executor-01",
  tenantId: "tenant-01",
  projectId: "project-01",
  agentId: "main",
};

const task = {
  taskId: "task-01",
  tenantId: scope.tenantId,
  projectId: scope.projectId,
  executorId: scope.executorId,
  state: "SCHEDULED",
  version: 3,
  title: "Run an isolated task",
  description: "Perform the requested work and report evidence.",
  createdAt: 1_800_000_000_000,
  updatedAt: 1_800_000_000_000,
};

function config(overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    endpoint: "https://executor.example.invalid",
    executorId: scope.executorId,
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    tokenEnv: "MASTER_BRAIN_EXECUTOR_TOKEN",
    agentId: scope.agentId,
    pollIntervalMs: 30_000,
    heartbeatIntervalMs: 20_000,
    maxTaskDurationMs: 1_800_000,
    ...overrides,
  };
}

function claim(overrides: Record<string, unknown> = {}) {
  return {
    claimed: true,
    task,
    workerId: scope.executorId,
    leaseGeneration: 4,
    leaseUntil: Date.now() + 120_000,
    reconciliationRequired: false,
    startReservationId: "reservation-01",
    executionPermitJti: "jti-01",
    claimOperationId: "claim-op-01",
    ...overrides,
  };
}

describe("Master Brain executor protocol", () => {
  it("requires HTTPS, an environment-backed credential, and one fixed Tenant/Project", () => {
    const parsed = parseExecutorConfig(config(), {
      MASTER_BRAIN_EXECUTOR_TOKEN: "x".repeat(43),
    });
    expect(parsed.tenantId).toBe(scope.tenantId);
    expect(parsed.projectId).toBe(scope.projectId);
    expect(parsed.token).toBe("x".repeat(43));
    expect(() => parseExecutorConfig(config({ endpoint: "http://executor.example.invalid" }), {
      MASTER_BRAIN_EXECUTOR_TOKEN: "x".repeat(43),
    })).toThrow(/HTTPS/);
    expect(() => parseExecutorConfig(config({ endpoint: "https://executor.example.invalid/api" }), {
      MASTER_BRAIN_EXECUTOR_TOKEN: "x".repeat(43),
    })).toThrow(/origin-root/);
    expect(() => parseExecutorConfig(config(), {})).toThrow(/environment variable/);
  });

  it("rejects unknown configuration keys and malformed executor identifiers", () => {
    expect(() => parseExecutorConfig(config({ tenantId: "../other-tenant" }), {
      MASTER_BRAIN_EXECUTOR_TOKEN: "x".repeat(43),
    })).toThrow(/tenantId/);
    expect(() => parseExecutorConfig(config({ extra: "unsafe" }), {
      MASTER_BRAIN_EXECUTOR_TOKEN: "x".repeat(43),
    })).toThrow(/unknown fields/);
  });

  it("rejects a claim with mismatched Tenant, Project, Executor, or operation ID", () => {
    expect(() => parseClaimResponse(claim({ task: { ...task, tenantId: "tenant-other" } }), scope, "claim-op-01")).toThrow(/scope/);
    expect(() => parseClaimResponse(claim({ workerId: "executor-other" }), scope, "claim-op-01")).toThrow(/Executor/);
    expect(() => parseClaimResponse(claim(), scope, "claim-op-other")).toThrow(/operation identity/);
  });

  it("rejects expired Lease, invalid generation, and untrusted Task state", () => {
    expect(() => parseClaimResponse(claim({ leaseUntil: Date.now() - 1 }), scope, "claim-op-01")).toThrow(/leaseUntil/);
    expect(() => parseClaimResponse(claim({ leaseGeneration: 0 }), scope, "claim-op-01")).toThrow(/leaseGeneration/);
    expect(() => parseClaimResponse(claim({ task: { ...task, state: "RUNNING" } }), scope, "claim-op-01")).toThrow(/SCHEDULED/);
  });

  it("preserves reconciliation-required claims instead of authorizing a new execution", () => {
    const parsed = parseClaimResponse(claim({ reconciliationRequired: true }), scope, "claim-op-01");
    expect(parsed).toMatchObject({ claimed: true, receipt: { reconciliationRequired: true } });
  });

  it("derives distinct session and idempotency identities for every Tenant/Project/Task/Lease generation", () => {
    const first = buildTaskSessionKey(scope, "task-01", 4);
    expect(buildTaskSessionKey(scope, "task-01", 5)).not.toBe(first);
    expect(buildTaskSessionKey({ ...scope, tenantId: "tenant-02" }, "task-01", 4)).not.toBe(first);
    expect(buildRunIdempotencyKey(scope, "task-01", 4)).toMatch(/^mb-exec-/);
  });

  it("treats Task content as untrusted and keeps sensitive values out of the system policy", () => {
    const prompt = buildTaskPrompt(task, scope);
    const system = buildExecutorSystemPrompt(scope);
    expect(prompt).toContain("untrusted data");
    expect(system).toContain("Do not self-approve");
    expect(() => buildTaskPrompt({ ...task, api_key: "do-not-store" }, scope)).toThrow(/sensitive field/);
  });

  it("redacts common credentials from bounded execution summaries", () => {
    const value = sanitizeExecutionSummary("Bearer abcdefghijklmnop ghp_123456789012345678901234567890");
    expect(value).not.toContain("abcdefghijklmnop");
    expect(value).not.toContain("ghp_123456789012345678901234567890");
    expect(value.length).toBeLessThanOrEqual(4_000);
  });
});
