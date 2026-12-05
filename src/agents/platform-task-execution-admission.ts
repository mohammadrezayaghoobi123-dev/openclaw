import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getAgentCommandAdmissionFacts } from "./agent-command-admission-facts.js";
import {
  createOperationalRunInstanceRef,
  getAdmittedRunDelegatedAuthority,
  prepareAgentRunAdmission,
  type AdmittedRunContext,
  type OperationalRunInstanceRef,
  type PreparedAgentRunAdmission,
} from "./admitted-run-context.js";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const RECEIPT_KEYS = [
  "admissionId",
  "jti",
  "taskId",
  "tenantId",
  "projectId",
  "principalId",
  "action",
  "resourceDigest",
  "taskDigest",
  "idempotencyKeyDigest",
  "inputHash",
  "membershipId",
  "membershipVersion",
  "policyScopeEpoch",
  "policyRuleVersion",
  "policyRuleResourceDigest",
  "policyDecisionId",
  "issuedAt",
  "expiresAt",
  "keyId",
  "grantDigest",
  "signerKeysetVersion",
  "createdAt",
] as const;
const platformTaskAuthorityIssuers = new WeakSet<object>();
const platformTaskAuthorityStates = new WeakMap<object, { claimed: boolean }>();
const platformTaskAuthoritiesByContext = new WeakMap<
  AdmittedRunContext,
  PlatformTaskExecutionAuthority
>();

export type PlatformTaskAdmissionReceipt = Readonly<{
  admissionId: string;
  jti: string;
  taskId: string;
  tenantId: string;
  projectId: string;
  principalId: string;
  action: string;
  resourceDigest: string;
  taskDigest: string;
  idempotencyKeyDigest: string;
  inputHash: string;
  membershipId: string;
  membershipVersion: number;
  policyScopeEpoch: number;
  policyRuleVersion: number;
  policyRuleResourceDigest: string;
  policyDecisionId: string;
  issuedAt: number;
  expiresAt: number;
  keyId: string;
  grantDigest: string;
  signerKeysetVersion: number | null;
  createdAt: number;
}>;

export type PlatformTaskExecutionScope = Readonly<{
  tenantId: string;
  projectId: string;
  taskId: string;
  executorId: string;
  taskVersion: number;
  taskState: "SCHEDULED" | "RUNNING" | "VERIFYING";
  leaseGeneration: number;
  startReservationId: string;
  executionPermitJti: string;
  claimOperationId: string;
  admissionReceipt: PlatformTaskAdmissionReceipt;
}>;

type CurrentPlatformTaskLease = PlatformTaskExecutionScope & Readonly<{
  leaseUntil: number;
}>;

/**
 * Host-owned source supplied by the authenticated Ledger adapter.
 * readCurrentLease must be a synchronous snapshot updated by the adapter's
 * lease-renewal owner; assertCurrent must fail after claim loss or revocation.
 */
export type PlatformTaskExecutionAuthoritySource = PlatformTaskExecutionScope & Readonly<{
  signal: AbortSignal;
  readCurrentLease: () => CurrentPlatformTaskLease;
  assertCurrent: () => void;
  retain?: () => () => void;
}>;

export type PlatformTaskExecutionAuthority = Readonly<{
  scope: PlatformTaskExecutionScope;
  signal: AbortSignal;
  assertCurrent: () => void;
  close: () => void;
}>;

export type PreparedPlatformTaskRunAdmission = Omit<PreparedAgentRunAdmission, "close"> & Readonly<{
  close: () => void;
}>;

function identifier(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) {
    throw new TypeError("Platform task " + field + " is invalid.");
  }
}

function assertSynchronousResult(value: unknown, field: string): void {
  if (value && typeof (value as { then?: unknown }).then === "function") {
    void Promise.resolve(value).catch(() => undefined);
    throw new TypeError("Platform task " + field + " must be synchronous.");
  }
}

function positiveInteger(value: unknown, field: string): asserts value is number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw new TypeError("Platform task " + field + " is invalid.");
  }
}

function nonNegativeInteger(value: unknown, field: string): asserts value is number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new TypeError("Platform task " + field + " is invalid.");
  }
}

function readAdmissionReceipt(
  value: PlatformTaskAdmissionReceipt,
  scope: Pick<PlatformTaskExecutionScope, "tenantId" | "projectId" | "taskId">,
): PlatformTaskAdmissionReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Platform task Admission Receipt is invalid.");
  }
  const keys = Object.keys(value).sort();
  const expected = [...RECEIPT_KEYS].sort();
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) {
    throw new TypeError("Platform task Admission Receipt has an unexpected shape.");
  }
  for (const field of ["admissionId", "jti", "principalId", "membershipId", "policyDecisionId", "keyId"] as const) {
    identifier(value[field], "admissionReceipt." + field);
  }
  if (
    value.tenantId !== scope.tenantId ||
    value.projectId !== scope.projectId ||
    value.taskId !== scope.taskId
  ) {
    throw new Error("Platform task Admission Receipt scope mismatch.");
  }
  if (
    typeof value.action !== "string" ||
    value.action.length < 1 ||
    value.action.length > 128 ||
    value.action.trim() !== value.action ||
    /[\u0000-\u001f\u007f]/.test(value.action)
  ) {
    throw new TypeError("Platform task Admission Receipt action is invalid.");
  }
  for (const field of ["resourceDigest", "taskDigest", "idempotencyKeyDigest", "inputHash", "grantDigest"] as const) {
    if (!SHA256.test(value[field])) {
      throw new TypeError("Platform task Admission Receipt " + field + " is invalid.");
    }
  }
  if (
    value.policyRuleResourceDigest !== "*" &&
    !SHA256.test(value.policyRuleResourceDigest)
  ) {
    throw new TypeError("Platform task Admission Receipt policyRuleResourceDigest is invalid.");
  }
  positiveInteger(value.membershipVersion, "admissionReceipt.membershipVersion");
  nonNegativeInteger(value.policyScopeEpoch, "admissionReceipt.policyScopeEpoch");
  positiveInteger(value.policyRuleVersion, "admissionReceipt.policyRuleVersion");
  positiveInteger(value.issuedAt, "admissionReceipt.issuedAt");
  positiveInteger(value.expiresAt, "admissionReceipt.expiresAt");
  positiveInteger(value.createdAt, "admissionReceipt.createdAt");
  if (value.signerKeysetVersion !== null) {
    positiveInteger(value.signerKeysetVersion, "admissionReceipt.signerKeysetVersion");
  }
  return Object.freeze(Object.fromEntries(
    RECEIPT_KEYS.map(key => [key, value[key]]),
  ) as unknown as PlatformTaskAdmissionReceipt);
}

export function validatePlatformTaskAdmissionReceipt(
  value: unknown,
  scope: Pick<PlatformTaskExecutionScope, "tenantId" | "projectId" | "taskId">,
): PlatformTaskAdmissionReceipt {
  return readAdmissionReceipt(value as PlatformTaskAdmissionReceipt, scope);
}

function receiptMatches(
  expected: PlatformTaskAdmissionReceipt,
  actual: PlatformTaskAdmissionReceipt,
): boolean {
  return RECEIPT_KEYS.every(key => actual?.[key] === expected[key]);
}

function readScope(source: PlatformTaskExecutionAuthoritySource): PlatformTaskExecutionScope {
  identifier(source.tenantId, "tenantId");
  identifier(source.projectId, "projectId");
  identifier(source.taskId, "taskId");
  identifier(source.executorId, "executorId");
  identifier(source.startReservationId, "startReservationId");
  identifier(source.executionPermitJti, "executionPermitJti");
  identifier(source.claimOperationId, "claimOperationId");
  if (!source.executionPermitJti.startsWith("esp-")) {
    throw new TypeError("Platform task execution permit JTI is invalid.");
  }
  positiveInteger(source.taskVersion, "taskVersion");
  positiveInteger(source.leaseGeneration, "leaseGeneration");
  if (!["SCHEDULED", "RUNNING", "VERIFYING"].includes(source.taskState)) {
    throw new TypeError("Platform task taskState is invalid.");
  }
  const identity = {
    tenantId: source.tenantId,
    projectId: source.projectId,
    taskId: source.taskId,
  };
  return Object.freeze({
    ...identity,
    executorId: source.executorId,
    taskVersion: source.taskVersion,
    taskState: source.taskState,
    leaseGeneration: source.leaseGeneration,
    startReservationId: source.startReservationId,
    executionPermitJti: source.executionPermitJti,
    claimOperationId: source.claimOperationId,
    admissionReceipt: readAdmissionReceipt(source.admissionReceipt, identity),
  });
}

function assertLeaseMatches(
  scope: PlatformTaskExecutionScope,
  lease: CurrentPlatformTaskLease,
  now: number,
): void {
  if (
    !lease ||
    lease.tenantId !== scope.tenantId ||
    lease.projectId !== scope.projectId ||
    lease.taskId !== scope.taskId ||
    lease.executorId !== scope.executorId ||
    lease.taskVersion !== scope.taskVersion ||
    lease.taskState !== scope.taskState ||
    lease.leaseGeneration !== scope.leaseGeneration ||
    lease.startReservationId !== scope.startReservationId ||
    lease.executionPermitJti !== scope.executionPermitJti ||
    lease.claimOperationId !== scope.claimOperationId ||
    !receiptMatches(scope.admissionReceipt, lease.admissionReceipt) ||
    !Number.isSafeInteger(lease.leaseUntil) ||
    lease.leaseUntil <= now
  ) {
    throw new Error("Platform task lease is no longer current.");
  }
}

/**
 * Creates a one-run capability from the authenticated Ledger adapter.
 * This function is for trusted host code only; never call it from public
 * request, task payload, model tool, or plugin-controlled input.
 */
export function createPlatformTaskExecutionAuthority(
  source: PlatformTaskExecutionAuthoritySource,
  options: { now?: () => number } = {},
): PlatformTaskExecutionAuthority {
  if (
    !source ||
    typeof source !== "object" ||
    !(source.signal instanceof AbortSignal) ||
    typeof source.readCurrentLease !== "function" ||
    typeof source.assertCurrent !== "function" ||
    (source.retain !== undefined && typeof source.retain !== "function")
  ) {
    throw new TypeError("Platform task execution authority source is invalid.");
  }
  const scope = readScope(source);
  const now = options.now ?? Date.now;
  const releaseSource = source.retain?.();
  if (releaseSource !== undefined && typeof releaseSource !== "function") {
    throw new TypeError("Platform task authority retain hook must return a synchronous release function.");
  }
  const revocation = new AbortController();
  const signal = AbortSignal.any([source.signal, revocation.signal]);
  let closed = false;
  let released = false;
  const close = () => {
    if (closed) return;
    closed = true;
    revocation.abort(new Error("Platform task execution authority is closed."));
    if (!released) {
      released = true;
      releaseSource?.();
    }
  };
  const assertCurrent = () => {
    signal.throwIfAborted();
    const assertionResult = source.assertCurrent() as unknown;
    assertSynchronousResult(assertionResult, "Lease assertion");
    const currentLease = source.readCurrentLease();
    assertSynchronousResult(currentLease, "current-Lease snapshot");
    assertLeaseMatches(scope, currentLease, now());
  };
  const authority = Object.freeze({
    scope,
    signal,
    assertCurrent,
    close,
  });
  platformTaskAuthorityIssuers.add(authority);
  platformTaskAuthorityStates.set(authority, { claimed: false });
  try {
    assertCurrent();
    return authority;
  } catch (error) {
    close();
    throw error;
  }
}

function assertPlatformTaskExecutionAuthority(
  authority: unknown,
): asserts authority is PlatformTaskExecutionAuthority {
  if (
    !authority ||
    typeof authority !== "object" ||
    !platformTaskAuthorityIssuers.has(authority)
  ) {
    throw new Error("Platform task authority must be issued by the OpenClaw host.");
  }
}

function claimPlatformTaskExecutionAuthority(
  authority: PlatformTaskExecutionAuthority,
): void {
  const state = platformTaskAuthorityStates.get(authority);
  if (!state || state.claimed) {
    throw new Error("Platform task execution authority is already bound to a run.");
  }
  state.claimed = true;
}

/**
 * Prepares one platform task run under the existing OpenClaw admitted-run
 * lifecycle. Runtime selection, fallback reuse, and close semantics stay owned
 * by admitted-run-context; the Ledger lease remains the external authority.
 */
export function preparePlatformTaskRunAdmission(params: {
  cfg: OpenClawConfig;
  runId: string;
  agentId: string;
  operationalRunInstance?: OperationalRunInstanceRef;
  authority: PlatformTaskExecutionAuthority;
  onAdmitted?: (context: AdmittedRunContext) => void | Promise<void>;
}): PreparedPlatformTaskRunAdmission {
  assertPlatformTaskExecutionAuthority(params.authority);
  claimPlatformTaskExecutionAuthority(params.authority);
  let prepared: PreparedAgentRunAdmission;
  try {
    params.authority.assertCurrent();
    const operationalRunInstance =
      params.operationalRunInstance ?? createOperationalRunInstanceRef(params.runId);
    const admissionFacts = getAgentCommandAdmissionFacts(operationalRunInstance);
    prepared = prepareAgentRunAdmission({
      cfg: params.cfg,
      runId: params.runId,
      agentId: params.agentId,
      operationalRunInstance,
      facts: {
        runId: params.runId,
        agentId: params.agentId,
        ingress: admissionFacts?.ingress ?? {
          kind: "system",
          boundary: "platform-task-executor",
          state: "present",
        },
        ...(admissionFacts?.invoker ? { invoker: admissionFacts.invoker } : {}),
        ...(admissionFacts?.representedSubject
          ? { representedSubject: admissionFacts.representedSubject }
          : {}),
        ...(admissionFacts?.assurance ? { assurance: admissionFacts.assurance } : {}),
      },
      assertSourceCurrent: params.authority.assertCurrent,
      onAdmitted: async context => {
        platformTaskAuthoritiesByContext.set(context, params.authority);
        try {
          await params.onAdmitted?.(context);
        } catch (error) {
          params.authority.close();
          throw error;
        }
      },
    });
  } catch (error) {
    params.authority.close();
    throw error;
  }
  let closed = false;
  return Object.freeze({
    ...prepared,
    close: () => {
      if (closed) return;
      closed = true;
      try {
        prepared.close();
      } finally {
        params.authority.close();
      }
    },
  });
}

/** Reads the exact host-issued platform task capability associated with a live run. */
export function readPlatformTaskExecutionAuthority(
  context: AdmittedRunContext,
): PlatformTaskExecutionAuthority | undefined {
  const authority = platformTaskAuthoritiesByContext.get(context);
  if (!authority || !getAdmittedRunDelegatedAuthority(context)) return undefined;
  try {
    authority.assertCurrent();
    return authority;
  } catch {
    return undefined;
  }
}
