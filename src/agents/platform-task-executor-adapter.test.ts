import { afterEach, describe, expect, it, vi } from "vitest";
import { agentCommandFromGatewayIngress } from "./agent-command.js";
import { getAgentCommandAdmissionFacts } from "./agent-command-admission-facts.js";
import {
  PlatformTaskExecutorClient,
  PlatformTaskExecutorError,
  preparePlatformTaskExecutorSession,
} from "./platform-task-executor-adapter.js";

vi.mock("./agent-command.js", () => ({
  agentCommandFromGatewayIngress: vi.fn(async (options: Record<string, unknown>) => {
    const assertSourceCurrent = options.assertSourceCurrent;
    if (typeof assertSourceCurrent === "function") assertSourceCurrent();
    return { answer: "result", resultId: "result-1" };
  }),
}));

const TENANT = "tenant-alpha";
const PROJECT = "project-red";
const TASK = "task-001";
const WORKER = "openclaw-primary";
const CLAIM_ID = "claim-operation-001";
const CREDENTIAL = "oec1.test-kid." + "A".repeat(43);
const RECEIPT_NOW = Date.now();
const ADMISSION_RECEIPT = {
  admissionId: "admission-001",
  jti: "admission-receipt-001",
  taskId: TASK,
  tenantId: TENANT,
  projectId: PROJECT,
  principalId: "principal-alpha",
  action: "task.execute",
  resourceDigest: "a".repeat(64),
  taskDigest: "b".repeat(64),
  idempotencyKeyDigest: "c".repeat(64),
  inputHash: "d".repeat(64),
  membershipId: "membership-alpha",
  membershipVersion: 2,
  policyScopeEpoch: 1,
  policyRuleVersion: 3,
  policyRuleResourceDigest: "*",
  policyDecisionId: "policy-decision-001",
  issuedAt: RECEIPT_NOW - 1_000,
  expiresAt: RECEIPT_NOW + 60_000,
  keyId: "tenant-key-1",
  grantDigest: "e".repeat(64),
  signerKeysetVersion: 1,
  createdAt: RECEIPT_NOW - 1_000,
};

function task(state: string, version: number) {
  return {
    taskId: TASK,
    tenantId: TENANT,
    projectId: PROJECT,
    executorId: WORKER,
    state,
    version,
    title: "Test task",
    description: "Perform a bounded test operation.",
  };
}

function makeFetch(options: {
  renewFails?: boolean;
  stateLeaseCurrent?: boolean;
  verifyArtifacts?: boolean;
  omitAdmissionReceipt?: boolean;
  admissionReceipt?: unknown;
  stateAdmissionReceipt?: unknown;
  verifyArtifactsThrows?: boolean;
  claimResponseLostOnce?: boolean;
  claimResponseBodyLostOnce?: boolean;
  claimResponseLostTwice?: boolean;
  claimRejected?: boolean;
} = {}) {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  let stateReads = 0;
  let claimCalls = 0;
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ path, body });

    if (path.endsWith("/claim")) {
      claimCalls += 1;
      if (options.claimResponseLostTwice || (options.claimResponseLostOnce && claimCalls === 1)) {
        // The Ledger accepted and committed this Claim, but the response was lost in transit.
        throw new TypeError("connection closed after Ledger commit");
      }
      if (options.claimResponseBodyLostOnce && claimCalls === 1) {
        const response = new Response("", { status: 200 });
        vi.spyOn(response, "text").mockRejectedValueOnce(new TypeError("response body stream lost"));
        return response;
      }
      if (options.claimRejected) return Response.json({ error: "CLAIM_CONFLICT" }, { status: 409 });
      return Response.json({
        claimed: true,
        replay: claimCalls > 1,
        workerId: WORKER,
        task: task("SCHEDULED", 1),
        leaseGeneration: 4,
        leaseUntil: Date.now() + 30_000,
        startReservationId: "reservation-001",
        executionPermitJti: "esp-permit-001",
        claimOperationId: CLAIM_ID,
        reconciliationRequired: false,
        ...(options.omitAdmissionReceipt ? {} : {
          admissionReceipt: options.admissionReceipt ?? ADMISSION_RECEIPT,
        }),
      });
    }
    if (path.endsWith("/state")) {
      stateReads += 1;
      const currentTask = stateReads === 1 ? task("SCHEDULED", 1) : task("RUNNING", 2);
      return Response.json({
        read: true,
        workerId: WORKER,
        task: currentTask,
        lease: {
          leaseGeneration: 4,
          leaseUntil: Date.now() + 30_000,
          startReservationId: "reservation-001",
          executionPermitJti: "esp-permit-001",
          admissionReceipt: options.stateAdmissionReceipt ?? options.admissionReceipt ?? ADMISSION_RECEIPT,
        },
        leaseCurrent: stateReads <= 2 ? true : (options.stateLeaseCurrent ?? true),
      });
    }
    if (path.endsWith("/transition")) {
      const nextState = String(body.nextState);
      return Response.json({
        updated: true,
        task: task(nextState, Number(body.expectedVersion) + 1),
      });
    }
    if (path.endsWith("/renew")) {
      if (options.renewFails) return Response.json({ error: "EXECUTOR_OPERATION_FORBIDDEN" }, { status: 409 });
      return Response.json({
        renewed: true,
        leaseGeneration: 4,
        leaseUntil: Date.now() + 30_000,
      });
    }
    if (path.endsWith("/release")) {
      return Response.json({ released: true, leaseGeneration: 4 });
    }
    return Response.json({ error: "NOT_FOUND" }, { status: 404 });
  });
  return { fetchImpl, calls };
}

async function prepare(options: {
  renewFails?: boolean;
  stateLeaseCurrent?: boolean;
  verifyArtifacts?: boolean;
  omitAdmissionReceipt?: boolean;
  admissionReceipt?: unknown;
  stateAdmissionReceipt?: unknown;
  verifyArtifactsThrows?: boolean;
  claimResponseLostOnce?: boolean;
  claimResponseBodyLostOnce?: boolean;
  claimResponseLostTwice?: boolean;
  claimRejected?: boolean;
} = {}) {
  const { fetchImpl, calls } = makeFetch(options);
  const session = await preparePlatformTaskExecutorSession({
    endpoint: "https://executor.example",
    credential: CREDENTIAL,
    workerId: WORKER,
    tenantId: TENANT,
    projectId: PROJECT,
    taskId: TASK,
    claimOperationId: CLAIM_ID,
    leaseMs: 30_000,
    safetyMarginMs: 5_000,
    agentId: "main",
    buildMessage: currentTask => currentTask.title + "\n" + currentTask.description,
    fetchImpl,
    verifyArtifacts: async () => {
      if (options.verifyArtifactsThrows) throw new Error("artifact store transport lost");
      return options.verifyArtifacts ?? true;
    },
  });
  return { session, calls, fetchImpl };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("tenant-scoped Platform Task Executor adapter", () => {
  it("claims, verifies scope, starts the Task and prepares the existing Agent Run Admission boundary", async () => {
    const { session, calls } = await prepare();
    expect(session.claim.workerId).toBe(WORKER);
    expect(session.task.state).toBe("RUNNING");
    expect(session.commandOptions.allowModelOverride).toBe(false);
    expect(session.commandOptions.operationalRunInstance?.runId).toContain(TASK);
    session.assertSourceCurrent();

    const facts = getAgentCommandAdmissionFacts(session.commandOptions.runContext);
    expect(session.commandOptions.platformTaskExecutionAuthority).toBeDefined();
    expect(session.commandOptions.abortSignal).toBe(
      session.commandOptions.platformTaskExecutionAuthority?.signal,
    );
    expect(facts).toMatchObject({
      runId: session.commandOptions.runId,
      agentId: "main",
      ingress: { kind: "task", boundary: "platform-task-executor", state: "present" },
      runtime: { kind: "gateway" },
      invoker: { state: "present", kind: "agent", rawPrincipalRef: "worker:" + WORKER },
      applicableGrants: [],
    });
    expect(facts?.assurance ?? []).toEqual([]);

    const result = await session.run({} as Parameters<typeof agentCommandFromGatewayIngress>[1]);
    expect(result).toMatchObject({ answer: "result" });
    expect(agentCommandFromGatewayIngress).toHaveBeenCalledTimes(1);
    expect(calls[0].body).not.toHaveProperty("workerId");
    await session.submitResult({ answer: "result" }, ["artifact://task-output/result-1"]);
    expect(calls.map(call => call.path)).toEqual([
      "/v1/executor/claim",
      "/v1/executor/state",
      "/v1/executor/transition",
      "/v1/executor/state",
      "/v1/executor/transition",
    ]);
    await session.close();
    expect(session.state).toBe("handed-off");
  });


  it("replays the exact same Claim when the response body stream is lost", async () => {
    const { session, calls } = await prepare({ claimResponseBodyLostOnce: true });
    const claims = calls.filter(call => call.path === "/v1/executor/claim");
    expect(claims).toHaveLength(2);
    expect(claims[1].body).toEqual(claims[0].body);
    expect(session.claim.replay).toBe(true);
    await session.close();
  });

  it("preserves an unknown Claim outcome after two ambiguous transport failures", async () => {
    const { fetchImpl, calls } = makeFetch({ claimResponseLostTwice: true });
    await expect(new PlatformTaskExecutorClient({
      endpoint: "https://executor.example",
      credential: CREDENTIAL,
      workerId: WORKER,
      fetchImpl,
    }).claim({
      tenantId: TENANT,
      projectId: PROJECT,
      taskId: TASK,
      claimOperationId: CLAIM_ID,
      leaseMs: 30_000,
    })).rejects.toMatchObject({ code: "EXECUTOR_CLAIM_OUTCOME_UNKNOWN" });
    const claims = calls.filter(call => call.path === "/v1/executor/claim");
    expect(claims).toHaveLength(2);
    expect(claims[1].body).toEqual(claims[0].body);
  });

  it("does not retry an explicit Ledger Claim rejection", async () => {
    const { fetchImpl, calls } = makeFetch({ claimRejected: true });
    await expect(new PlatformTaskExecutorClient({
      endpoint: "https://executor.example",
      credential: CREDENTIAL,
      workerId: WORKER,
      fetchImpl,
    }).claim({
      tenantId: TENANT,
      projectId: PROJECT,
      taskId: TASK,
      claimOperationId: CLAIM_ID,
      leaseMs: 30_000,
    })).rejects.toMatchObject({ code: "CLAIM_CONFLICT", status: 409 });
    expect(calls.filter(call => call.path === "/v1/executor/claim")).toHaveLength(1);
  });

  it("replays the exact same Ledger Claim operation after the response is lost", async () => {
    const { session, calls } = await prepare({ claimResponseLostOnce: true });
    const claims = calls.filter(call => call.path === "/v1/executor/claim");
    expect(claims).toHaveLength(2);
    expect(claims[0].body).toEqual({
      tenantId: TENANT,
      projectId: PROJECT,
      taskId: TASK,
      claimOperationId: CLAIM_ID,
      leaseMs: 30_000,
    });
    expect(claims[1].body).toEqual(claims[0].body);
    expect(session.claim.replay).toBe(true);
    expect(session.claim.leaseGeneration).toBe(4);
    expect(session.claim.startReservationId).toBe("reservation-001");
    expect(session.claim.admissionReceipt).toEqual(ADMISSION_RECEIPT);
    await session.close();
  });

  it("rejects a claim response without the Ledger-owned Admission Receipt", async () => {
    await expect(prepare({ omitAdmissionReceipt: true }))
      .rejects.toMatchObject({ code: "EXECUTOR_CLAIM_RECEIPT_INVALID" });
  });

  it("rejects an Admission Receipt bound to another tenant", async () => {
    await expect(prepare({
      admissionReceipt: { ...ADMISSION_RECEIPT, tenantId: "tenant-other" },
    })).rejects.toMatchObject({ code: "EXECUTOR_CLAIM_RECEIPT_INVALID" });
  });


  it("rejects a Ledger Lease read-back whose Admission Receipt differs from the original Claim", async () => {
    await expect(prepare({
      stateAdmissionReceipt: { ...ADMISSION_RECEIPT, jti: "receipt-substituted" },
    })).rejects.toMatchObject({ code: "EXECUTOR_STATE_RECEIPT_INVALID" });
  });

  it("keeps artifact-store transport ambiguity UNKNOWN instead of recording BLOCKED", async () => {
    const { session, calls } = await prepare({ verifyArtifactsThrows: true });
    await expect(session.submitResult(
      { answer: "unverified" },
      ["artifact://task-output/result-uncertain"],
    )).rejects.toMatchObject({ code: "RESULT_ARTIFACT_VERIFICATION_UNKNOWN" });
    expect(session.state).toBe("unknown");
    expect(calls.filter(call =>
      call.path === "/v1/executor/transition" && call.body.nextState === "BLOCKED",
    )).toHaveLength(0);
  });
  it("renews before the safety margin and keeps the same fencing generation", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-05T12:00:00.000Z"));
    const { session, calls } = await prepare();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(calls.some(call => call.path === "/v1/executor/renew")).toBe(true);
    expect(session.state).toBe("active");
    session.assertSourceCurrent();
    await session.close();
  });

  it("aborts and rejects the next source assertion when renewal and state reconciliation fail", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-05T12:00:00.000Z"));
    const { session } = await prepare({ renewFails: true, stateLeaseCurrent: false });
    await vi.advanceTimersByTimeAsync(25_000);
    expect(session.state).toBe("lost");
    expect(session.signal.aborted).toBe(true);
    expect(() => session.assertSourceCurrent()).toThrow(PlatformTaskExecutorError);
    await session.close();
  });

  it("hands off only after durable artifact verification and an integrity digest", async () => {
    const { session, calls } = await prepare();
    await session.submitResult({ answer: "verified" }, ["artifact://task-output/result-1"]);
    expect(session.state).toBe("handed-off");
    const transition = calls.filter(call => call.path === "/v1/executor/transition").at(-1);
    expect(transition?.body).toMatchObject({
      expectedState: "RUNNING",
      nextState: "VERIFYING",
      leaseGeneration: 4,
      evidence: {
        resultDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
        artifactRefs: ["artifact://task-output/result-1"],
      },
    });
    await session.close();
  });

  it("blocks and relinquishes the Task when the artifact store cannot verify the result", async () => {
    const { session, calls } = await prepare({ verifyArtifacts: false });
    await expect(session.submitResult({ answer: "unverifiable" }, ["artifact://task-output/missing"]))
      .rejects.toMatchObject({ code: "DURABLE_RESULT_ARTIFACT_NOT_VERIFIED" });
    expect(session.state).toBe("handed-off");
    expect(calls.filter(call => call.path === "/v1/executor/transition").at(-1)?.body)
      .toMatchObject({ nextState: "BLOCKED", evidence: { reasonCode: "RESULT_ARTIFACT_UNAVAILABLE" } });
    await session.close();
  });

  it("keeps a run outcome UNKNOWN when it closes without a durable result", async () => {
    const { session, calls } = await prepare();
    await session.close();
    expect(session.state).toBe("unknown");
    expect(calls.filter(call =>
      call.path === "/v1/executor/transition" && call.body.nextState === "BLOCKED",
    )).toHaveLength(0);
  });

  it("keeps an ambiguous runtime failure UNKNOWN instead of recording BLOCKED", async () => {
    const { session, calls } = await prepare();
    vi.mocked(agentCommandFromGatewayIngress).mockRejectedValueOnce(new Error("runtime transport lost"));
    await expect(session.run({} as Parameters<typeof agentCommandFromGatewayIngress>[1]))
      .rejects.toThrow("runtime transport lost");
    expect(session.state).toBe("unknown");
    expect(calls.filter(call =>
      call.path === "/v1/executor/transition" && call.body.nextState === "BLOCKED",
    )).toHaveLength(0);
    expect(calls.some(call => call.path === "/v1/executor/release")).toBe(false);
  });

  it("rejects non-HTTPS endpoints and never accepts a caller-selected worker identity", async () => {
    const { PlatformTaskExecutorClient } = await import("./platform-task-executor-adapter.js");
    expect(() => new PlatformTaskExecutorClient({
      endpoint: "http://executor.example",
      credential: CREDENTIAL,
      workerId: WORKER,
    })).toThrow(PlatformTaskExecutorError);
  });
});
