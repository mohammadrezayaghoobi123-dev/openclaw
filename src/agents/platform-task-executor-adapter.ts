import { createHash, randomUUID } from "node:crypto";
import { agentCommandFromGatewayIngress } from "./agent-command.js";
import { attachAgentCommandAdmissionFacts } from "./agent-command-admission-facts.js";
import {
  createPlatformTaskExecutionAuthority,
  validatePlatformTaskAdmissionReceipt,
  type PlatformTaskAdmissionReceipt,
  type PlatformTaskExecutionAuthority,
} from "./platform-task-execution-admission.js";
import { createOperationalRunInstanceRef } from "./operational-run-instance.js";
import type { AgentCommandGatewayIngressOpts } from "./command/types.js";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const CREDENTIAL = /^oec1\.[A-Za-z0-9._-]{1,32}\.[A-Za-z0-9_-]{43,86}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const MIN_LEASE_MS = 1_000;
const MAX_LEASE_MS = 300_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_RESULT_BYTES = 1024 * 1024;

export type PlatformTaskExecutorTask = Readonly<{
  taskId: string;
  tenantId: string;
  projectId: string;
  state: string;
  version: number;
  executorId?: string;
  assignedAgentId?: string;
  title?: string;
  description?: string;
  [key: string]: unknown;
}>;

export type PlatformTaskExecutorClaim = Readonly<{
  claimed: true;
  replay: boolean;
  workerId: string;
  task: PlatformTaskExecutorTask;
  leaseGeneration: number;
  leaseUntil: number;
  startReservationId: string;
  executionPermitJti: string;
  claimOperationId: string;
  admissionReceipt: PlatformTaskAdmissionReceipt;
  reconciliationRequired: false;
}>;

type ExecutorStateReceipt = {
  read: true;
  workerId: string;
  task: PlatformTaskExecutorTask;
  lease: {
    leaseGeneration: number;
    leaseUntil: number;
    startReservationId: string;
    executionPermitJti: string;
    admissionReceipt: PlatformTaskAdmissionReceipt;
  } | null;
  leaseCurrent: boolean;
};

type ExecutorTransitionReceipt = {
  updated: boolean;
  reason?: string;
  task?: PlatformTaskExecutorTask;
};

export class PlatformTaskExecutorError extends Error {
  readonly code: string;
  readonly status?: number;

  constructor(code: string, status?: number) {
    super(code);
    this.name = "PlatformTaskExecutorError";
    this.code = code;
    this.status = status;
  }
}

function validIdentifier(value: unknown): value is string {
  return typeof value === "string" && IDENTIFIER.test(value);
}

function assertLeaseMs(value: number): void {
  if (!Number.isSafeInteger(value) || value < MIN_LEASE_MS || value > MAX_LEASE_MS) {
    throw new PlatformTaskExecutorError("INVALID_LEASE_DURATION");
  }
}

function stableJson(value: unknown, ancestors = new WeakSet<object>()): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new PlatformTaskExecutorError("RESULT_NOT_CANONICAL");
    return JSON.stringify(value);
  }
  if (typeof value !== "object") {
    throw new PlatformTaskExecutorError("RESULT_NOT_CANONICAL");
  }
  if (ancestors.has(value)) throw new PlatformTaskExecutorError("RESULT_NOT_CANONICAL");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return "[" + value.map(item => stableJson(item, ancestors)).join(",") + "]";
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new PlatformTaskExecutorError("RESULT_NOT_CANONICAL");
    }
    const keys = Object.keys(value).sort();
    return "{" + keys.map(key => JSON.stringify(key) + ":" + stableJson(
      (value as Record<string, unknown>)[key],
      ancestors,
    )).join(",") + "}";
  } finally {
    ancestors.delete(value);
  }
}

function assertTaskIdentity(
  task: PlatformTaskExecutorTask,
  expected: { taskId: string; tenantId: string; projectId: string; workerId: string },
): void {
  const executorId = task.executorId ?? task.assignedAgentId;
  if (
    task.taskId !== expected.taskId ||
    task.tenantId !== expected.tenantId ||
    task.projectId !== expected.projectId ||
    executorId !== expected.workerId ||
    !Number.isSafeInteger(task.version) ||
    task.version < 1
  ) {
    throw new PlatformTaskExecutorError("TASK_SCOPE_OR_ASSIGNEE_MISMATCH");
  }
}

export type PlatformTaskExecutorClientOptions = {
  endpoint: string;
  credential: string;
  workerId: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
};

export class PlatformTaskExecutorClient {
  private readonly endpoint: URL;
  private readonly credential: string;
  private readonly workerId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(options: PlatformTaskExecutorClientOptions) {
    const endpoint = new URL(options.endpoint);
    if (
      endpoint.protocol !== "https:" ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash
    ) {
      throw new PlatformTaskExecutorError("HTTPS_EXECUTOR_ENDPOINT_REQUIRED");
    }
    if (!CREDENTIAL.test(options.credential)) {
      throw new PlatformTaskExecutorError("INVALID_EXECUTOR_CREDENTIAL");
    }
    if (!validIdentifier(options.workerId)) {
      throw new PlatformTaskExecutorError("INVALID_EXECUTOR_WORKER_ID");
    }
    const timeoutMs = options.timeoutMs ?? 10_000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60_000) {
      throw new PlatformTaskExecutorError("INVALID_EXECUTOR_TIMEOUT");
    }
    this.endpoint = endpoint;
    this.credential = options.credential;
    this.workerId = options.workerId;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = timeoutMs;
    this.now = options.now ?? Date.now;
  }

  private async request<T>(
    operation: string,
    body: Record<string, unknown>,
    serializedBody = JSON.stringify(body),
  ): Promise<T> {
    const url = new URL("/v1/executor/" + operation, this.endpoint);
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: "Bearer " + this.credential,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: serializedBody,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new PlatformTaskExecutorError("EXECUTOR_GATEWAY_UNAVAILABLE");
    }
    let text: string;
    try {
      text = await response.text();
    } catch {
      throw new PlatformTaskExecutorError("EXECUTOR_GATEWAY_UNAVAILABLE");
    }
    if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
      throw new PlatformTaskExecutorError("EXECUTOR_RESPONSE_TOO_LARGE", response.status);
    }
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new PlatformTaskExecutorError("EXECUTOR_RESPONSE_INVALID", response.status);
    }
    if (!response.ok) {
      const code = payload && typeof payload === "object" && "error" in payload &&
        typeof payload.error === "string"
        ? payload.error
        : "EXECUTOR_GATEWAY_REJECTED";
      throw new PlatformTaskExecutorError(code, response.status);
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new PlatformTaskExecutorError("EXECUTOR_RESPONSE_INVALID", response.status);
    }
    return payload as T;
  }

  async claim(input: {
    tenantId: string;
    projectId: string;
    taskId: string;
    claimOperationId: string;
    leaseMs: number;
  }): Promise<PlatformTaskExecutorClaim> {
    if (
      !validIdentifier(input.tenantId) ||
      !validIdentifier(input.projectId) ||
      !validIdentifier(input.taskId) ||
      !validIdentifier(input.claimOperationId)
    ) {
      throw new PlatformTaskExecutorError("INVALID_CLAIM_SCOPE");
    }
    assertLeaseMs(input.leaseMs);
    // Freeze the exact bytes so an ambiguous response can only replay the same idempotent Claim.
    const serializedClaim = JSON.stringify(input);
    let result: PlatformTaskExecutorClaim;
    try {
      result = await this.request<PlatformTaskExecutorClaim>("claim", input, serializedClaim);
    } catch (error) {
      if (!(error instanceof PlatformTaskExecutorError) || error.code !== "EXECUTOR_GATEWAY_UNAVAILABLE") {
        throw error;
      }
      try {
        result = await this.request<PlatformTaskExecutorClaim>("claim", input, serializedClaim);
      } catch (retryError) {
        if (retryError instanceof PlatformTaskExecutorError &&
            retryError.code === "EXECUTOR_GATEWAY_UNAVAILABLE") {
          throw new PlatformTaskExecutorError("EXECUTOR_CLAIM_OUTCOME_UNKNOWN");
        }
        throw retryError;
      }
    }
    if (
      result.claimed !== true ||
      result.workerId !== this.workerId ||
      result.claimOperationId !== input.claimOperationId ||
      result.reconciliationRequired !== false ||
      typeof result.replay !== "boolean" ||
      !Number.isSafeInteger(result.leaseGeneration) ||
      result.leaseGeneration < 1 ||
      !Number.isSafeInteger(result.leaseUntil) ||
      result.leaseUntil <= this.now() ||
      !validIdentifier(result.startReservationId) ||
      !validIdentifier(result.executionPermitJti)
    ) {
      throw new PlatformTaskExecutorError("EXECUTOR_CLAIM_RECEIPT_INVALID");
    }
    assertTaskIdentity(result.task, { ...input, workerId: this.workerId });
    let admissionReceipt: PlatformTaskAdmissionReceipt;
    try {
      admissionReceipt = validatePlatformTaskAdmissionReceipt(result.admissionReceipt, input);
    } catch {
      throw new PlatformTaskExecutorError("EXECUTOR_CLAIM_RECEIPT_INVALID");
    }
    if (!["SCHEDULED", "RUNNING"].includes(result.task.state)) {
      throw new PlatformTaskExecutorError("TASK_NOT_EXECUTABLE");
    }
    if (result.task.state === "RUNNING" && !result.replay) {
      throw new PlatformTaskExecutorError("TASK_REQUIRES_RECONCILIATION");
    }
    return Object.freeze({ ...result, admissionReceipt });
  }

  async state(
    scope: { tenantId: string; projectId: string; taskId: string },
    expectedAdmissionReceipt?: PlatformTaskAdmissionReceipt,
  ): Promise<ExecutorStateReceipt> {
    const result = await this.request<ExecutorStateReceipt>("state", scope);
    if (
      result.read !== true ||
      result.workerId !== this.workerId ||
      !result.task ||
      !Object.prototype.hasOwnProperty.call(result, "lease") ||
      (result.lease !== null && (!result.lease ||
        !Number.isSafeInteger(result.lease.leaseGeneration) ||
        !Number.isSafeInteger(result.lease.leaseUntil) ||
        !validIdentifier(result.lease.startReservationId) ||
        !validIdentifier(result.lease.executionPermitJti)
      )))
    ) {
      throw new PlatformTaskExecutorError("EXECUTOR_STATE_RECEIPT_INVALID");
    }
    assertTaskIdentity(result.task, { ...scope, workerId: this.workerId });
    if (result.lease) {
      try {
        const receipt = validatePlatformTaskAdmissionReceipt(result.lease.admissionReceipt, scope);
        if (
          expectedAdmissionReceipt &&
          stableJson(receipt) !== stableJson(expectedAdmissionReceipt)
        ) {
          throw new Error("Admission Receipt changed during Lease reconciliation.");
        }
        result = { ...result, lease: { ...result.lease, admissionReceipt: receipt } };
      } catch {
        throw new PlatformTaskExecutorError("EXECUTOR_STATE_RECEIPT_INVALID");
      }
    }
    return result;
  }

  async renew(input: {
    tenantId: string;
    projectId: string;
    taskId: string;
    leaseGeneration: number;
    leaseMs: number;
  }): Promise<{ renewed: true; leaseGeneration: number; leaseUntil: number }> {
    assertLeaseMs(input.leaseMs);
    if (!Number.isSafeInteger(input.leaseGeneration) || input.leaseGeneration < 1) {
      throw new PlatformTaskExecutorError("INVALID_LEASE_GENERATION");
    }
    const result = await this.request<{ renewed: boolean; leaseGeneration: number; leaseUntil: number }>(
      "renew",
      input,
    );
    if (
      result.renewed !== true ||
      result.leaseGeneration !== input.leaseGeneration ||
      !Number.isSafeInteger(result.leaseUntil) ||
      result.leaseUntil <= this.now()
    ) {
      throw new PlatformTaskExecutorError("EXECUTOR_LEASE_RENEWAL_REJECTED");
    }
    return result as { renewed: true; leaseGeneration: number; leaseUntil: number };
  }

  async release(input: {
    tenantId: string;
    projectId: string;
    taskId: string;
    leaseGeneration: number;
  }): Promise<{ released: boolean; leaseGeneration: number }> {
    return this.request("release", input);
  }

  async transition(input: {
    tenantId: string;
    projectId: string;
    taskId: string;
    leaseGeneration: number;
    expectedVersion: number;
    expectedState: "SCHEDULED" | "RUNNING";
    nextState: "RUNNING" | "VERIFYING" | "BLOCKED" | "FAILED" | "RETRY_WAIT";
    evidence: Record<string, unknown>;
  }): Promise<ExecutorTransitionReceipt> {
    return this.request("transition", input);
  }
}

type TimerHandle = ReturnType<typeof setTimeout>;
type TimerApi = {
  setTimeout: (callback: () => void, delayMs: number) => TimerHandle;
  clearTimeout: (handle: TimerHandle) => void;
};

export type PlatformTaskExecutorSessionOptions = {
  endpoint: string;
  credential: string;
  workerId: string;
  tenantId: string;
  projectId: string;
  taskId: string;
  claimOperationId: string;
  leaseMs: number;
  safetyMarginMs: number;
  agentId: string;
  verifyArtifacts: (refs: string[], resultDigest: string, task: PlatformTaskExecutorTask) => Promise<boolean>;
  buildMessage: (task: PlatformTaskExecutorTask) => string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timers?: TimerApi;
};

export class PlatformTaskExecutorSession {
  readonly task: PlatformTaskExecutorTask;
  readonly claim: PlatformTaskExecutorClaim;
  readonly commandOptions: AgentCommandGatewayIngressOpts;
  readonly signal: AbortSignal;
  private readonly client: PlatformTaskExecutorClient;
  private readonly controller = new AbortController();
  private readonly now: () => number;
  private readonly timers: TimerApi;
  private readonly safetyMarginMs: number;
  private readonly leaseMs: number;
  private readonly verifyArtifacts: (refs: string[], resultDigest: string, task: PlatformTaskExecutorTask) => Promise<boolean>;
  private leaseUntil: number;
  private stateValue: "active" | "handed-off" | "lost" | "unknown" | "closed" = "active";
  private executionAuthority?: PlatformTaskExecutionAuthority;
  private timer?: TimerHandle;
  private renewing?: Promise<void>;

  constructor(options: {
    client: PlatformTaskExecutorClient;
    claim: PlatformTaskExecutorClaim;
    task: PlatformTaskExecutorTask;
    leaseUntil: number;
    safetyMarginMs: number;
    leaseMs: number;
    verifyArtifacts: (refs: string[], resultDigest: string, task: PlatformTaskExecutorTask) => Promise<boolean>;
    now: () => number;
    timers: TimerApi;
    commandOptions: AgentCommandGatewayIngressOpts;
  }) {
    this.client = options.client;
    this.claim = options.claim;
    this.task = options.task;
    this.leaseUntil = options.leaseUntil;
    this.safetyMarginMs = options.safetyMarginMs;
    this.leaseMs = options.leaseMs;
    this.verifyArtifacts = options.verifyArtifacts;
    this.now = options.now;
    this.timers = options.timers;
    this.signal = this.controller.signal;
    if (this.task.state !== "RUNNING") {
      throw new PlatformTaskExecutorError("TASK_NOT_EXECUTABLE");
    }
    const authorityScope = {
      tenantId: this.task.tenantId,
      projectId: this.task.projectId,
      taskId: this.task.taskId,
      executorId: this.claim.workerId,
      taskVersion: this.task.version,
      taskState: "RUNNING" as const,
      leaseGeneration: this.claim.leaseGeneration,
      startReservationId: this.claim.startReservationId,
      executionPermitJti: this.claim.executionPermitJti,
      claimOperationId: this.claim.claimOperationId,
      admissionReceipt: this.claim.admissionReceipt,
    };
    this.executionAuthority = createPlatformTaskExecutionAuthority({
      ...authorityScope,
      signal: this.signal,
      readCurrentLease: () => ({ ...authorityScope, leaseUntil: this.leaseUntil }),
      assertCurrent: this.assertSourceCurrent,
    }, { now: this.now });
    this.commandOptions = Object.freeze({
      ...options.commandOptions,
      abortSignal: this.executionAuthority.signal,
      platformTaskExecutionAuthority: this.executionAuthority,
    });
  }

  get state(): "active" | "handed-off" | "lost" | "unknown" | "closed" {
    return this.stateValue;
  }

  assertSourceCurrent = (): void => {
    if (
      this.stateValue !== "active" ||
      this.signal.aborted ||
      this.now() >= this.leaseUntil - this.safetyMarginMs
    ) {
      this.markLost();
      throw new PlatformTaskExecutorError("PLATFORM_TASK_LEASE_NOT_CURRENT");
    }
  };

  startRenewal(): void {
    this.assertSourceCurrent();
    this.scheduleRenewal();
  }

  private scheduleRenewal(): void {
    if (this.timer) this.timers.clearTimeout(this.timer);
    if (this.stateValue !== "active") return;
    const delay = Math.max(0, this.leaseUntil - this.now() - this.safetyMarginMs);
    this.timer = this.timers.setTimeout(() => {
      void this.renewLease();
    }, delay);
  }

  async renewLease(): Promise<void> {
    if (this.stateValue !== "active") return;
    if (this.renewing) return this.renewing;
    this.renewing = (async () => {
      try {
        const renewed = await this.client.renew({
          tenantId: this.claim.task.tenantId,
          projectId: this.claim.task.projectId,
          taskId: this.claim.task.taskId,
          leaseGeneration: this.claim.leaseGeneration,
          leaseMs: this.leaseMs,
        });
        if (renewed.leaseUntil <= this.now() + this.safetyMarginMs) {
          throw new PlatformTaskExecutorError("EXECUTOR_LEASE_RENEWAL_TOO_SHORT");
        }
        this.leaseUntil = renewed.leaseUntil;
        this.scheduleRenewal();
      } catch {
        try {
          const state = await this.client.state({
            tenantId: this.claim.task.tenantId,
            projectId: this.claim.task.projectId,
            taskId: this.claim.task.taskId,
          }, this.claim.admissionReceipt);
          if (
            state.leaseCurrent &&
            state.lease?.leaseGeneration === this.claim.leaseGeneration &&
            state.lease.leaseUntil > this.now() + this.safetyMarginMs &&
            state.task.state === "RUNNING"
          ) {
            this.leaseUntil = state.lease.leaseUntil;
            this.scheduleRenewal();
            return;
          }
        } catch {
          this.markUnknown();
          return;
        }
        this.markLost();
      } finally {
        this.renewing = undefined;
      }
    })();
    return this.renewing;
  }

  private markLost(): void {
    if (this.stateValue !== "active") return;
    this.stateValue = "lost";
    if (this.timer) this.timers.clearTimeout(this.timer);
    this.timer = undefined;
    this.controller.abort(new PlatformTaskExecutorError("PLATFORM_TASK_LEASE_LOST"));
    this.executionAuthority?.close();
  }

  private markUnknown(): void {
    if (this.stateValue !== "active") return;
    this.stateValue = "unknown";
    if (this.timer) this.timers.clearTimeout(this.timer);
    this.timer = undefined;
    this.controller.abort(new PlatformTaskExecutorError("PLATFORM_TASK_OUTCOME_UNKNOWN"));
    this.executionAuthority?.close();
  }

  private async transition(nextState: "VERIFYING" | "BLOCKED" | "FAILED" | "RETRY_WAIT", evidence: Record<string, unknown>): Promise<void> {
    this.assertSourceCurrent();
    const input = {
      tenantId: this.claim.task.tenantId,
      projectId: this.claim.task.projectId,
      taskId: this.claim.task.taskId,
      leaseGeneration: this.claim.leaseGeneration,
      expectedVersion: this.task.version,
      expectedState: "RUNNING" as const,
      nextState,
      evidence,
    };
    let result: ExecutorTransitionReceipt | undefined;
    try {
      result = await this.client.transition(input);
    } catch {
      // Reconcile the exact task, fencing generation, and immutable Receipt.
    }

    if (!result?.updated || result.task?.state !== nextState ||
        result.task.version !== this.task.version + 1) {
      let state: ExecutorStateReceipt;
      try {
        state = await this.client.state({
          tenantId: this.claim.task.tenantId,
          projectId: this.claim.task.projectId,
          taskId: this.claim.task.taskId,
        }, this.claim.admissionReceipt);
      } catch {
        this.markUnknown();
        throw new PlatformTaskExecutorError("EXECUTOR_TRANSITION_OUTCOME_UNKNOWN");
      }
      if (
        state.task.state === nextState &&
        state.task.version === this.task.version + 1 &&
        state.lease?.leaseGeneration === this.claim.leaseGeneration &&
        !state.leaseCurrent
      ) {
        this.handoff();
        return;
      }
      if (
        state.task.state !== "RUNNING" ||
        !state.leaseCurrent ||
        state.lease?.leaseGeneration !== this.claim.leaseGeneration
      ) {
        this.markLost();
        throw new PlatformTaskExecutorError("EXECUTOR_TRANSITION_OUTCOME_UNKNOWN");
      }
      try {
        result = await this.client.transition(input);
      } catch {
        this.markUnknown();
        throw new PlatformTaskExecutorError("EXECUTOR_TRANSITION_OUTCOME_UNKNOWN");
      }
      if (!result.updated || result.task?.state !== nextState ||
          result.task.version !== this.task.version + 1) {
        this.markLost();
        throw new PlatformTaskExecutorError(result.reason ?? "EXECUTOR_TASK_TRANSITION_REJECTED");
      }
    }
    this.handoff();
  }

  private handoff(): void {
    if (this.timer) this.timers.clearTimeout(this.timer);
    this.timer = undefined;
    this.stateValue = "handed-off";
    this.controller.abort(new PlatformTaskExecutorError("PLATFORM_TASK_HANDOFF"));
    this.executionAuthority?.close();
  }

  async submitResult(result: unknown, artifactRefs: string[]): Promise<void> {
    if (!Array.isArray(artifactRefs) || artifactRefs.length < 1 || artifactRefs.length > 32 ||
        artifactRefs.some(ref => typeof ref !== "string" ||
          !/^(?:artifact:\/\/|sha256:)[A-Za-z0-9._:/-]{1,256}$/.test(ref))) {
      throw new PlatformTaskExecutorError("DURABLE_RESULT_ARTIFACT_REQUIRED");
    }
    const encoded = stableJson(result);
    if (Buffer.byteLength(encoded, "utf8") > MAX_RESULT_BYTES) {
      throw new PlatformTaskExecutorError("RESULT_EXCEEDS_HASHING_LIMIT");
    }
    const resultDigest = createHash("sha256").update(encoded).digest("hex");
    let verified: boolean;
    try {
      verified = await this.verifyArtifacts(artifactRefs, resultDigest, this.task);
    } catch {
      this.markUnknown();
      throw new PlatformTaskExecutorError("RESULT_ARTIFACT_VERIFICATION_UNKNOWN");
    }
    if (!verified) {
      try { await this.markBlocked("RESULT_ARTIFACT_UNAVAILABLE"); } catch { this.markLost(); }
      throw new PlatformTaskExecutorError("DURABLE_RESULT_ARTIFACT_NOT_VERIFIED");
    }
    await this.transition("VERIFYING", { resultDigest, artifactRefs });
  }

  async markBlocked(reasonCode: string): Promise<void> {
    if (!validIdentifier(reasonCode)) throw new PlatformTaskExecutorError("INVALID_EXECUTOR_REASON_CODE");
    await this.transition("BLOCKED", { reasonCode });
  }

  async run(
    runtime: Parameters<typeof agentCommandFromGatewayIngress>[1],
    deps?: Parameters<typeof agentCommandFromGatewayIngress>[2],
  ): Promise<Awaited<ReturnType<typeof agentCommandFromGatewayIngress>>> {
    this.assertSourceCurrent();
    try {
      const result = await agentCommandFromGatewayIngress(this.commandOptions, runtime, deps);
      this.assertSourceCurrent();
      return result;
    } catch (error) {
      this.markUnknown();
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.stateValue === "closed" || this.stateValue === "handed-off" ||
        this.stateValue === "unknown") return;
    if (this.timer) this.timers.clearTimeout(this.timer);
    this.timer = undefined;
    if (this.stateValue === "active") {
      this.markUnknown();
      return;
    }
    if (this.stateValue === "lost") {
      this.stateValue = "closed";
      this.controller.abort(new PlatformTaskExecutorError("PLATFORM_TASK_SESSION_CLOSED"));
      this.executionAuthority?.close();
    }
  }
}

export async function preparePlatformTaskExecutorSession(options: PlatformTaskExecutorSessionOptions): Promise<PlatformTaskExecutorSession> {
  const now = options.now ?? Date.now;
  const timers = options.timers ?? { setTimeout, clearTimeout };
  assertLeaseMs(options.leaseMs);
  if (!Number.isSafeInteger(options.safetyMarginMs) ||
      options.safetyMarginMs < 100 ||
      options.safetyMarginMs >= options.leaseMs) {
    throw new PlatformTaskExecutorError("INVALID_LEASE_SAFETY_MARGIN");
  }
  if (typeof options.verifyArtifacts !== "function" || typeof options.buildMessage !== "function") {
    throw new PlatformTaskExecutorError("PLATFORM_TASK_ARTIFACT_AND_MESSAGE_ADAPTERS_REQUIRED");
  }
  if (!validIdentifier(options.agentId) || !validIdentifier(options.workerId) ||
      !validIdentifier(options.tenantId) || !validIdentifier(options.projectId) ||
      !validIdentifier(options.taskId) || !validIdentifier(options.claimOperationId)) {
    throw new PlatformTaskExecutorError("INVALID_PLATFORM_TASK_SESSION_SCOPE");
  }

  const client = new PlatformTaskExecutorClient({
    endpoint: options.endpoint,
    credential: options.credential,
    workerId: options.workerId,
    fetchImpl: options.fetchImpl,
    now,
  });
  const claim = await client.claim({
    tenantId: options.tenantId,
    projectId: options.projectId,
    taskId: options.taskId,
    claimOperationId: options.claimOperationId,
    leaseMs: options.leaseMs,
  });

  let task = claim.task;
  try {
    let state = await client.state({
      tenantId: options.tenantId,
      projectId: options.projectId,
      taskId: options.taskId,
    }, claim.admissionReceipt);
    if (
      !state.lease ||
      !state.leaseCurrent ||
      state.lease.leaseGeneration !== claim.leaseGeneration ||
      state.lease.leaseUntil <= now()
    ) {
      throw new PlatformTaskExecutorError("PLATFORM_TASK_LEASE_NOT_CURRENT");
    }
    task = state.task;
    if (task.state === "SCHEDULED") {
      const startInput = {
        tenantId: options.tenantId,
        projectId: options.projectId,
        taskId: options.taskId,
        leaseGeneration: claim.leaseGeneration,
        expectedVersion: task.version,
        expectedState: "SCHEDULED" as const,
        nextState: "RUNNING" as const,
        evidence: {},
      };
      let started: ExecutorTransitionReceipt | undefined;
      try { started = await client.transition(startInput); } catch {
        // Reconcile the exact Task/Lease before deciding whether the start transition committed.
      }
      if (!started?.updated || started.task?.state !== "RUNNING" ||
          started.task.version !== task.version + 1) {
        state = await client.state({
          tenantId: options.tenantId,
          projectId: options.projectId,
          taskId: options.taskId,
        }, claim.admissionReceipt);
        if (
          state.task.state === "RUNNING" &&
          state.leaseCurrent &&
          state.lease?.leaseGeneration === claim.leaseGeneration
        ) {
          task = state.task;
        } else if (
          state.task.state === "SCHEDULED" &&
          state.leaseCurrent &&
          state.lease?.leaseGeneration === claim.leaseGeneration
        ) {
          const retried = await client.transition(startInput);
          if (!retried.updated || retried.task?.state !== "RUNNING" ||
              retried.task.version !== task.version + 1) {
            state = await client.state({
              tenantId: options.tenantId,
              projectId: options.projectId,
              taskId: options.taskId,
            }, claim.admissionReceipt);
            if (
              state.task.state !== "RUNNING" ||
              !state.leaseCurrent ||
              state.lease?.leaseGeneration !== claim.leaseGeneration
            ) {
              throw new PlatformTaskExecutorError("PLATFORM_TASK_START_TRANSITION_REJECTED");
            }
            task = state.task;
          } else {
            task = retried.task;
          }
        } else {
          throw new PlatformTaskExecutorError("PLATFORM_TASK_START_TRANSITION_REJECTED");
        }
      } else {
        task = started.task;
      }
    } else if (task.state !== "RUNNING" || !claim.replay) {
      throw new PlatformTaskExecutorError("TASK_REQUIRES_RECONCILIATION");
    }

    state = await client.state({
      tenantId: options.tenantId,
      projectId: options.projectId,
      taskId: options.taskId,
    }, claim.admissionReceipt);
    if (
      !state.lease ||
      !state.leaseCurrent ||
      state.lease.leaseGeneration !== claim.leaseGeneration ||
      state.task.state !== "RUNNING" ||
      state.lease.leaseUntil <= now()
    ) {
      throw new PlatformTaskExecutorError("PLATFORM_TASK_LEASE_NOT_CURRENT");
    }
    task = state.task;

    const runId = "platform-task:" + options.taskId + ":" + claim.leaseGeneration + ":" + randomUUID();
    const runContext = {} as NonNullable<AgentCommandGatewayIngressOpts["runContext"]>;
    attachAgentCommandAdmissionFacts(runContext, {
      runId,
      agentId: options.agentId,
      ingress: { kind: "task", boundary: "platform-task-executor", state: "present" },
      runtime: { kind: "gateway" },
      invoker: { state: "present", kind: "agent", rawPrincipalRef: "worker:" + options.workerId },
      applicableGrants: [],
    });
    const message = options.buildMessage(task);
    if (typeof message !== "string" || message.length < 1 || message.length > 64_000) {
      throw new PlatformTaskExecutorError("INVALID_PLATFORM_TASK_MESSAGE");
    }

    const session = new PlatformTaskExecutorSession({
      client,
      claim,
      task,
      leaseUntil: state.lease.leaseUntil,
      safetyMarginMs: options.safetyMarginMs,
      leaseMs: options.leaseMs,
      verifyArtifacts: options.verifyArtifacts,
      now,
      timers,
      commandOptions: {
        message,
        agentId: options.agentId,
        runId,
        allowModelOverride: false,
        operationalRunInstance: createOperationalRunInstanceRef(runId),
        assertSourceCurrent: () => {
          session.assertSourceCurrent();
        },
        runContext,
      },
    });
    session.startRenewal();
    return session;
  } catch (error) {
    try {
      await client.release({
        tenantId: options.tenantId,
        projectId: options.projectId,
        taskId: options.taskId,
        leaseGeneration: claim.leaseGeneration,
      });
    } catch {
      // A failed release remains UNKNOWN; the Lease expires under Ledger control.
    }
    throw error;
  }
}
