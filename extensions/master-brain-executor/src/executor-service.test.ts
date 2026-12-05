import { afterEach, describe, expect, it, vi } from "vitest";
import { createMasterBrainExecutorService } from "./executor-service.js";
import type { ExecutorConfig } from "./protocol.js";

const scope = {
  executorId: "openclaw-executor-01",
  tenantId: "tenant-01",
  projectId: "project-01",
  agentId: "main",
};

const config: ExecutorConfig = {
  enabled: true,
  endpoint: "https://scheduler.example.invalid",
  ...scope,
  tokenEnv: "MASTER_BRAIN_EXECUTOR_TOKEN",
  token: "x".repeat(43),
  pollIntervalMs: 30_000,
  heartbeatIntervalMs: 20_000,
  maxTaskDurationMs: 600_000,
};

const task = {
  taskId: "task-01",
  tenantId: scope.tenantId,
  projectId: scope.projectId,
  executorId: scope.executorId,
  state: "SCHEDULED",
  version: 3,
  title: "Test task",
  description: "Perform the isolated task and return evidence.",
  createdAt: 1_800_000_000_000,
  updatedAt: 1_800_000_000_000,
};

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

function makeStore() {
  const values = new Map<string, unknown>();
  return {
    values,
    async lookup(key: string) { return values.get(key); },
    async register(key: string, value: unknown) { values.set(key, value); },
    async registerIfAbsent(key: string, value: unknown) {
      if (values.has(key)) return false;
      values.set(key, value);
      return true;
    },
    async delete(key: string) { return values.delete(key); },
  };
}

function makeHarness(options: {
  waitResult?: Record<string, unknown>;
  reconciliationRequired?: boolean;
  claimFailureOnce?: boolean;
} = {}) {
  const store = makeStore();
  let scheduled: { run: () => Promise<unknown> } | undefined;
  const run = vi.fn(async (params: Record<string, unknown>) => {
    (params.assertCurrent as (() => void) | undefined)?.();
    return { runId: "openclaw-run-01" };
  });
  const waitForRun = vi.fn(async () => options.waitResult ?? {
    status: "ok",
    terminalReply: { disposition: "visible", text: "Created a scoped patch and verified the focused tests." },
  });
  const runtime = {
    state: {
      openKeyedStoreV2: () => store,
    },
    agent: {
      session: {
        getSessionEntryAsync: async () => ({ sessionId: "session-01" }),
        createSessionEntry: vi.fn(),
      },
    },
    subagent: {
      run,
      waitForRun,
    },
  };
  const api = { runtime };
  const controller = new AbortController();
  const ctx = {
    config: {},
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    scheduler: {
      signal: controller.signal,
      schedule: (params: { run: () => Promise<unknown> }) => {
        scheduled = params;
        return { cancel() {}, stop: async () => {} };
      },
    },
  };

  let claimCount = 0;
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    requests.push({ path: url.pathname, body });
    if (url.pathname.endsWith("/claim")) {
      claimCount += 1;
      if (options.claimFailureOnce && claimCount === 1) {
        throw new Error("simulated lost claim acknowledgement");
      }
      return new Response(JSON.stringify({
        claimed: true,
        task,
        workerId: scope.executorId,
        leaseGeneration: 4,
        leaseUntil: Date.now() + 120_000,
        reconciliationRequired: options.reconciliationRequired ?? false,
        startReservationId: "reservation-01",
        executionPermitJti: "jti-01",
        claimOperationId: body.claimOperationId,
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.pathname.endsWith("/start")) {
      return new Response(JSON.stringify({
        started: true,
        task: { ...task, state: "RUNNING", version: 4 },
        leaseUntil: Date.now() + 120_000,
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.pathname.endsWith("/renew")) {
      return new Response(JSON.stringify({
        renewed: true,
        leaseGeneration: 4,
        leaseUntil: Date.now() + 120_000,
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.pathname.endsWith("/verify")) {
      return new Response(JSON.stringify({
        updated: true,
        released: false,
        leaseRetained: true,
        task: { ...task, state: body.outcome === "success" ? "VERIFYING" : "BLOCKED", version: 5 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const service = createMasterBrainExecutorService(api as never, config);
  return {
    service,
    ctx,
    store,
    requests,
    run,
    waitForRun,
    runScheduled: async () => {
      if (!scheduled) throw new Error("Service did not schedule its polling job.");
      await scheduled.run();
    },
  };
}

describe("Master Brain tenant-scoped executor service", () => {
  it("claims one Task, starts it through the host run boundary, and hands it to independent review", async () => {
    const harness = makeHarness();
    await harness.service.start(harness.ctx as never);
    await harness.runScheduled();

    expect(harness.requests.map(item => item.path)).toEqual([
      "/executor/v1/claim",
      "/executor/v1/start",
      "/executor/v1/verify",
    ]);
    expect(harness.requests[1].body).toMatchObject({
      taskId: task.taskId,
      leaseGeneration: 4,
      expectedVersion: 3,
    });
    expect(harness.requests[1].body.claimOperationId).toBe(harness.requests[0].body.claimOperationId);
    expect(harness.requests[2].body).toMatchObject({
      taskId: task.taskId,
      leaseGeneration: 4,
      runId: "openclaw-run-01",
      outcome: "success",
    });
    expect(harness.run).toHaveBeenCalledTimes(1);
    expect(harness.run.mock.calls[0][0]).toMatchObject({
      sessionKey: expect.stringContaining("master-brain-"),
      idempotencyKey: expect.stringContaining("mb-exec-"),
    });
    expect(harness.store.values.has("active-execution")).toBe(false);
  });

  it("reuses the exact claimOperationId after a lost claim acknowledgement", async () => {
    const harness = makeHarness({ claimFailureOnce: true });
    await harness.service.start(harness.ctx as never);
    await harness.runScheduled();
    const firstClaimId = harness.requests[0].body.claimOperationId;
    expect(harness.store.values.has("claim-operation")).toBe(true);

    await harness.runScheduled();
    const secondClaimId = harness.requests[1].body.claimOperationId;
    expect(secondClaimId).toBe(firstClaimId);
    expect(harness.requests.some(item => item.path === "/executor/v1/start")).toBe(true);
  });

  it("preserves UNKNOWN and never verifies or re-runs an uncertain Agent outcome", async () => {
    const harness = makeHarness({ waitResult: { status: "timeout" } });
    await harness.service.start(harness.ctx as never);
    await harness.runScheduled();

    const active = await harness.store.lookup("active-execution") as {
      active?: { status?: string; unknownReason?: string };
    };
    expect(active.active?.status).toBe("UNKNOWN");
    expect(active.active?.unknownReason).toBe("OPENCLAW_RUN_OUTCOME_UNCERTAIN");
    expect(harness.requests.some(item => item.path === "/executor/v1/verify")).toBe(false);
    expect(harness.run).toHaveBeenCalledTimes(1);

    await harness.runScheduled();
    expect(harness.requests.filter(item => item.path === "/executor/v1/claim")).toHaveLength(1);
    expect(harness.run).toHaveBeenCalledTimes(1);
  });

  it("quarantines Ledger claims that require prior-run reconciliation", async () => {
    const harness = makeHarness({ reconciliationRequired: true });
    await harness.service.start(harness.ctx as never);
    await harness.runScheduled();
    const active = await harness.store.lookup("active-execution") as {
      active?: { status?: string; unknownReason?: string };
    };
    expect(active.active?.status).toBe("UNKNOWN");
    expect(active.active?.unknownReason).toBe("LEDGER_RECONCILIATION_REQUIRED");
    expect(harness.run).not.toHaveBeenCalled();
    expect(harness.requests.some(item => item.path === "/executor/v1/start")).toBe(false);
  });
});
