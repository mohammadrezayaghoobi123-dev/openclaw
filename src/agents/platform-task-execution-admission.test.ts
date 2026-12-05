import { afterEach, expect, it, vi } from "vitest";
import {
  createPlatformTaskExecutionAuthority,
  preparePlatformTaskRunAdmission,
  readPlatformTaskExecutionAuthority,
} from "./platform-task-execution-admission.js";

const scope = {
  tenantId: "tenant-ada",
  projectId: "project-engineering",
  taskId: "task-42",
  executorId: "openclaw-executor-1",
  taskVersion: 7,
  taskState: "SCHEDULED" as const,
  leaseGeneration: 3,
  startReservationId: "start-reservation-42",
  executionPermitJti: "esp-42",
  claimOperationId: "claim-operation-42",
  admissionReceipt: {
    admissionId: "admission-42",
    jti: "admission-receipt-42",
    taskId: "task-42",
    tenantId: "tenant-ada",
    projectId: "project-engineering",
    principalId: "principal-ada",
    action: "task.create",
    resourceDigest: "a".repeat(64),
    taskDigest: "b".repeat(64),
    idempotencyKeyDigest: "c".repeat(64),
    inputHash: "d".repeat(64),
    membershipId: "membership-ada",
    membershipVersion: 5,
    policyScopeEpoch: 9,
    policyRuleVersion: 4,
    policyRuleResourceDigest: "*",
    policyDecisionId: "policy-decision-42",
    issuedAt: 1_799_999_000_000,
    expiresAt: 1_800_000_120_000,
    keyId: "tenant-key-1",
    grantDigest: "e".repeat(64),
    signerKeysetVersion: 2,
    createdAt: 1_799_999_000_000,
  },
};

function createSource(now = 1_800_000_000_000) {
  let currentLease = {
    ...scope,
    leaseUntil: now + 60_000,
  };
  const signalController = new AbortController();
  const release = vi.fn();
  const assertCurrent = vi.fn(() => {
    if (signalController.signal.aborted) {
      throw new Error("platform task lease was revoked");
    }
    const lease = currentLease;
    if (
      lease.tenantId !== scope.tenantId ||
      lease.projectId !== scope.projectId ||
      lease.taskId !== scope.taskId ||
      lease.executorId !== scope.executorId ||
      lease.taskVersion !== scope.taskVersion ||
      lease.leaseGeneration !== scope.leaseGeneration ||
      lease.startReservationId !== scope.startReservationId ||
      lease.executionPermitJti !== scope.executionPermitJti ||
      lease.claimOperationId !== scope.claimOperationId ||
      lease.leaseUntil <= now
    ) {
      throw new Error("platform task lease is no longer current");
    }
  });
  const source = {
    ...scope,
    signal: signalController.signal,
    readCurrentLease: () => currentLease,
    assertCurrent,
    retain: vi.fn(() => release),
  };
  return {
    source,
    assertCurrent,
    release,
    abort: () => signalController.abort(new Error("revoked")),
    replaceLease: (next: typeof currentLease) => {
      currentLease = next;
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

it("admits a run only under the exact live tenant/project/task lease", async () => {
  const fixture = createSource();
  const authority = createPlatformTaskExecutionAuthority(fixture.source, {
    now: () => 1_800_000_000_000,
  });
  const prepared = preparePlatformTaskRunAdmission({
    cfg: {},
    runId: "platform-run-42",
    agentId: "main",
    operationalRunInstance: {
      instanceId: "instance-42",
      runId: "platform-run-42",
    },
    authority,
  });

  const admitted = await prepared.admit("embedded");
  expect(readPlatformTaskExecutionAuthority(admitted)).toBe(authority);
  expect(readPlatformTaskExecutionAuthority({ ...admitted })).toBeUndefined();
  expect(authority.scope).toEqual(scope);
  expect(fixture.assertCurrent).toHaveBeenCalled();
  prepared.close();
  expect(authority.signal.aborted).toBe(true);
  expect(readPlatformTaskExecutionAuthority(admitted)).toBeUndefined();
  expect(() => authority.assertCurrent()).toThrow("closed");
});

it.each([
  ["tenant", { tenantId: "tenant-other" }],
  ["project", { projectId: "project-other" }],
  ["task", { taskId: "task-other" }],
  ["executor", { executorId: "executor-other" }],
  ["lease generation", { leaseGeneration: 4 }],
  ["task version", { taskVersion: 8 }],
  ["start reservation", { startReservationId: "start-other" }],
  ["permit JTI", { executionPermitJti: "esp-other" }],
  ["claim operation", { claimOperationId: "claim-other" }],
  ["admission receipt membership version", {
    admissionReceipt: { ...scope.admissionReceipt, membershipVersion: 6 },
  }],
  ["admission receipt policy epoch", {
    admissionReceipt: { ...scope.admissionReceipt, policyScopeEpoch: 10 },
  }],
  ["admission receipt resource digest", {
    admissionReceipt: { ...scope.admissionReceipt, resourceDigest: "f".repeat(64) },
  }],
] as const)("rejects a changed %s binding before execution", (_label, change) => {
  const fixture = createSource();
  const authority = createPlatformTaskExecutionAuthority(fixture.source, {
    now: () => 1_800_000_000_000,
  });
  fixture.replaceLease({
    ...fixture.source.readCurrentLease(),
    ...change,
  });
  expect(() => authority.assertCurrent()).toThrow("no longer current");
});

it("rejects asynchronous Ledger authority hooks and releases their retained capability", () => {
  const assertion = createSource();
  expect(() => createPlatformTaskExecutionAuthority({
    ...assertion.source,
    assertCurrent: (() => Promise.resolve()) as unknown as () => void,
  }, { now: () => 1_800_000_000_000 })).toThrow("Lease assertion must be synchronous");
  expect(assertion.release).toHaveBeenCalledOnce();

  const snapshot = createSource();
  expect(() => createPlatformTaskExecutionAuthority({
    ...snapshot.source,
    readCurrentLease: (() => Promise.resolve(snapshot.source.readCurrentLease())) as unknown as () => never,
  }, { now: () => 1_800_000_000_000 })).toThrow("current-Lease snapshot must be synchronous");
  expect(snapshot.release).toHaveBeenCalledOnce();
});

it("rejects an Admission Receipt outside the claimed tenant/project/Task or with an invalid digest", () => {
  const fixture = createSource();
  expect(() => createPlatformTaskExecutionAuthority({
    ...fixture.source,
    admissionReceipt: {
      ...scope.admissionReceipt,
      tenantId: "tenant-other",
    },
  }, { now: () => 1_800_000_000_000 })).toThrow("Admission Receipt scope mismatch");

  expect(() => createPlatformTaskExecutionAuthority({
    ...fixture.source,
    admissionReceipt: {
      ...scope.admissionReceipt,
      grantDigest: "not-a-digest",
    },
  }, { now: () => 1_800_000_000_000 })).toThrow("grantDigest is invalid");
});

it("rejects expired, revoked, or unavailable lease state", () => {
  const expired = createSource();
  const expiredAuthority = createPlatformTaskExecutionAuthority(expired.source, {
    now: () => 1_800_000_000_000,
  });
  expired.replaceLease({
    ...expired.source.readCurrentLease(),
    leaseUntil: 1_799_999_999_999,
  });
  expect(() => expiredAuthority.assertCurrent()).toThrow("no longer current");

  const revoked = createSource();
  const revokedAuthority = createPlatformTaskExecutionAuthority(revoked.source, {
    now: () => 1_800_000_000_000,
  });
  revoked.abort();
  expect(() => revokedAuthority.assertCurrent()).toThrow("revoked");

  const unavailable = createSource();
  unavailable.replaceLease({
    ...unavailable.source.readCurrentLease(),
    leaseUntil: 1_800_000_060_000,
  });
  expect(() => createPlatformTaskExecutionAuthority({
    ...unavailable.source,
    readCurrentLease: () => {
      throw new Error("Ledger unavailable");
    },
  }, { now: () => 1_800_000_000_000 })).toThrow("Ledger unavailable");
});

it("allows only one prepared run to claim a platform task authority", async () => {
  const fixture = createSource();
  const authority = createPlatformTaskExecutionAuthority(fixture.source, {
    now: () => 1_800_000_000_000,
  });
  const first = preparePlatformTaskRunAdmission({
    cfg: {},
    runId: "platform-run-single-owner",
    agentId: "main",
    authority,
  });
  expect(() => preparePlatformTaskRunAdmission({
    cfg: {},
    runId: "platform-run-second-owner",
    agentId: "main",
    authority,
  })).toThrow("already bound to a run");
  expect(authority.signal.aborted).toBe(false);
  const admitted = await first.admit("embedded");
  expect(readPlatformTaskExecutionAuthority(admitted)).toBe(authority);
  first.close();
  expect(authority.signal.aborted).toBe(true);
});

it("closes and releases the authority when the Lease is already stale before preparation", () => {
  const fixture = createSource();
  const authority = createPlatformTaskExecutionAuthority(fixture.source, {
    now: () => 1_800_000_000_000,
  });
  fixture.replaceLease({
    ...fixture.source.readCurrentLease(),
    leaseGeneration: scope.leaseGeneration + 1,
  });
  expect(() => preparePlatformTaskRunAdmission({
    cfg: {},
    runId: "platform-run-stale-before-prepare",
    agentId: "main",
    authority,
  })).toThrow("no longer current");
  expect(authority.signal.aborted).toBe(true);
  expect(fixture.source.retain).toHaveBeenCalledOnce();
  expect(fixture.release).toHaveBeenCalledOnce();
});

it("rejects a caller-created object that is not a host-issued capability", () => {
  expect(() => preparePlatformTaskRunAdmission({
    cfg: {},
    runId: "platform-run-forged-authority",
    agentId: "main",
    authority: {} as never,
  })).toThrow("must be issued by the OpenClaw host");
});

it("revokes the platform lease capability when admitted-run binding fails", async () => {
  const fixture = createSource();
  const authority = createPlatformTaskExecutionAuthority(fixture.source, {
    now: () => 1_800_000_000_000,
  });
  const prepared = preparePlatformTaskRunAdmission({
    cfg: {},
    runId: "platform-run-binding-failure",
    agentId: "main",
    authority,
    onAdmitted: () => {
      throw new Error("host run binding failed");
    },
  });
  await expect(prepared.admit("embedded")).rejects.toThrow("host run binding failed");
  expect(authority.signal.aborted).toBe(true);
});

it("reuses one admitted context across runtime fallback and never revives after close", async () => {
  const fixture = createSource();
  const authority = createPlatformTaskExecutionAuthority(fixture.source, {
    now: () => 1_800_000_000_000,
  });
  const prepared = preparePlatformTaskRunAdmission({
    cfg: {},
    runId: "platform-run-fallback",
    agentId: "main",
    operationalRunInstance: {
      instanceId: "instance-fallback",
      runId: "platform-run-fallback",
    },
    authority,
  });

  const first = await prepared.admit("embedded", "embedded-1");
  const fallback = await prepared.admit("plugin-harness", "plugin-1");
  expect(fallback).toBe(first);
  expect(readPlatformTaskExecutionAuthority(first)).toBe(authority);
  prepared.close();
  expect(readPlatformTaskExecutionAuthority(first)).toBeUndefined();
  expect(() => authority.assertCurrent()).toThrow("closed");
  await expect(prepared.admit("embedded")).rejects.toThrow("already closed");
});

it("rejects an execution-action string because the Ledger Admission Receipt is task.create", () => {
  const fixture = createSource();
  expect(() => createPlatformTaskExecutionAuthority({
    ...fixture.source,
    admissionReceipt: { ...scope.admissionReceipt, action: "task.execute" },
  }, { now: () => 1_800_000_000_000 })).toThrow("Admission Receipt action is invalid");
});
