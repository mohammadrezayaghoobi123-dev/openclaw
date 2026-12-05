import type {
  OpenClawPluginApi,
  OpenClawPluginServiceContextV2,
  OpenClawPluginServiceV2,
} from "openclaw/plugin-sdk/plugin-entry";
import { createExecutorApiClient, ExecutorApiError } from "./client.js";
import {
  buildExecutorSystemPrompt,
  buildRunIdempotencyKey,
  buildTaskPrompt,
  buildTaskSessionKey,
  parseClaimResponse,
  sanitizeExecutionSummary,
  sha256Hex,
  type ClaimReceipt,
  type ExecutorConfig,
} from "./protocol.js";

type Finalization = {
  outcome: "success" | "failed";
  runId: string;
  resultDigest: string;
  summary: string;
};

type ActiveExecution = {
  status: "CLAIMED" | "RUNNING" | "FINALIZATION_PENDING" | "UNKNOWN";
  claim: ClaimReceipt;
  sessionKey: string;
  runId?: string;
  startedAt?: number;
  finalization?: Finalization;
  unknownReason?: string;
};

type StoredExecutorState = {
  claimOperationId?: string;
  active?: ActiveExecution;
};

const STORE_NAMESPACE = "tenant-scoped-executor-v1";
const CLAIM_OPERATION_KEY = "claim-operation";
const ACTIVE_KEY = "active-execution";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeReason(error: unknown): string {
  if (error instanceof ExecutorApiError) return error.code;
  return error instanceof Error ? error.name : "EXECUTOR_OPERATION_FAILED";
}

function assertStartResponse(value: unknown, claim: ClaimReceipt): {
  task: ClaimReceipt["task"];
  leaseUntil: number;
} {
  if (!isRecord(value) || value.started !== true || !isRecord(value.task) ||
      value.task.taskId !== claim.task.taskId ||
      value.task.tenantId !== claim.task.tenantId ||
      value.task.projectId !== claim.task.projectId ||
      (value.task.executorId ?? value.task.assignedAgentId) !== claim.workerId ||
      value.task.state !== "RUNNING" ||
      !Number.isSafeInteger(value.task.version) || Number(value.task.version) <= claim.task.version ||
      !Number.isSafeInteger(value.leaseUntil) || Number(value.leaseUntil) <= Date.now()) {
    throw new Error("Ledger start receipt is not a matching RUNNING transition.");
  }
  return {
    task: { ...value.task, executorId: value.task.executorId ?? value.task.assignedAgentId } as ClaimReceipt["task"],
    leaseUntil: Number(value.leaseUntil),
  };
}

function assertRenewResponse(value: unknown, generation: number): number {
  if (!isRecord(value) || value.renewed !== true ||
      value.leaseGeneration !== generation ||
      !Number.isSafeInteger(value.leaseUntil) || Number(value.leaseUntil) <= Date.now()) {
    throw new Error("Ledger Lease renewal was not confirmed.");
  }
  return Number(value.leaseUntil);
}

function isFinalizedResponse(value: unknown, outcome: "success" | "failed"): boolean {
  const expectedState = outcome === "success" ? "VERIFYING" : "BLOCKED";
  return isRecord(value) && value.updated === true && value.leaseRetained === true &&
    isRecord(value.task) && value.task.state === expectedState;
}

async function ensureTaskSession(
  api: OpenClawPluginApi,
  ctx: OpenClawPluginServiceContextV2,
  config: ExecutorConfig,
  sessionKey: string,
): Promise<void> {
  const existing = await api.runtime.agent.session.getSessionEntryAsync({
    sessionKey,
    agentId: config.agentId,
  });
  if (existing) return;
  try {
    await api.runtime.agent.session.createSessionEntry({
      cfg: ctx.config,
      key: sessionKey,
      agentId: config.agentId,
      initialEntry: { agentHarnessId: "embedded" },
    });
  } catch (error) {
    const recovered = await api.runtime.agent.session.getSessionEntryAsync({
      sessionKey,
      agentId: config.agentId,
    });
    if (!recovered) throw error;
  }
}

export function createMasterBrainExecutorService(
  api: OpenClawPluginApi,
  config: ExecutorConfig,
): OpenClawPluginServiceV2 {
  const client = createExecutorApiClient(config);

  return {
    id: "master-brain-executor",
    apiVersion: 2,
    async start(ctx) {
      const store = api.runtime.state.openKeyedStoreV2<StoredExecutorState>({
        namespace: STORE_NAMESPACE,
        maxEntries: 64,
        retention: "bounded",
        overflowPolicy: "reject-new",
      });
      let busy = false;

      const markUnknown = async (active: ActiveExecution, reason: string) => {
        const next: ActiveExecution = {
          ...active,
          status: "UNKNOWN",
          unknownReason: reason,
        };
        await store.register(ACTIVE_KEY, { active: next });
        ctx.logger.warn("Master Brain execution quarantined as UNKNOWN", {
          executorId: config.executorId,
          tenantId: config.tenantId,
          projectId: config.projectId,
          taskId: active.claim.task.taskId,
          leaseGeneration: active.claim.leaseGeneration,
          reason,
        });
      };

      const saveActive = async (active: ActiveExecution) => {
        await store.register(ACTIVE_KEY, { active });
      };

      const finalize = async (active: ActiveExecution): Promise<void> => {
        if (!active.finalization) {
          await markUnknown(active, "FINALIZATION_EVIDENCE_MISSING");
          return;
        }
        try {
          const result = await client.verify({
            taskId: active.claim.task.taskId,
            leaseGeneration: active.claim.leaseGeneration,
            expectedVersion: active.claim.task.version,
            runId: active.finalization.runId,
            resultDigest: active.finalization.resultDigest,
            summary: active.finalization.summary,
            outcome: active.finalization.outcome,
          }, ctx.scheduler.signal);
          if (!isFinalizedResponse(result, active.finalization.outcome)) {
            await markUnknown(active, "LEDGER_FINALIZATION_OR_RELEASE_UNCONFIRMED");
            return;
          }
          await store.delete(ACTIVE_KEY);
          ctx.logger.info("Master Brain task handed off for independent review", {
            executorId: config.executorId,
            tenantId: config.tenantId,
            projectId: config.projectId,
            taskId: active.claim.task.taskId,
            leaseGeneration: active.claim.leaseGeneration,
            state: active.finalization.outcome === "success" ? "VERIFYING" : "BLOCKED",
          });
        } catch (error) {
          if (error instanceof ExecutorApiError && error.status >= 400 && error.status < 500) {
            await markUnknown(active, error.code);
            return;
          }
          // The exact result is durable locally; retrying the same digest/run ID is idempotent.
          ctx.logger.warn("Master Brain finalization acknowledgement is uncertain; retaining evidence", {
            executorId: config.executorId,
            taskId: active.claim.task.taskId,
            reason: safeReason(error),
          });
        }
      };

      const processActive = async (active: ActiveExecution): Promise<void> => {
        if (active.status === "UNKNOWN") return;
        if (active.status === "FINALIZATION_PENDING") {
          await finalize(active);
          return;
        }

        if (active.claim.reconciliationRequired) {
          await markUnknown(active, "LEDGER_RECONCILIATION_REQUIRED");
          return;
        }

        if (active.status === "CLAIMED") {
          const started = await client.start({
            taskId: active.claim.task.taskId,
            leaseGeneration: active.claim.leaseGeneration,
            expectedVersion: active.claim.task.version,
            claimOperationId: active.claim.claimOperationId,
          }, ctx.scheduler.signal);
          const receipt = assertStartResponse(started, active.claim);
          active = {
            ...active,
            status: "RUNNING",
            claim: {
              ...active.claim,
              task: receipt.task,
              leaseUntil: receipt.leaseUntil,
            },
            startedAt: Date.now(),
            sessionKey: buildTaskSessionKey(
              config,
              active.claim.task.taskId,
              active.claim.leaseGeneration,
            ),
          };
          await saveActive(active);
        }

        if (active.status !== "RUNNING") return;
        if (ctx.scheduler.signal.aborted) {
          await markUnknown(active, "GATEWAY_SERVICE_STOPPING");
          return;
        }

        let runId = active.runId;
        if (!runId) {
          await ensureTaskSession(api, ctx, config, active.sessionKey);
          let run;
          try {
            run = await api.runtime.subagent.run({
              sessionKey: active.sessionKey,
              message: buildTaskPrompt(active.claim.task, config),
              extraSystemPrompt: buildExecutorSystemPrompt(config),
              promptMode: "minimal",
              idempotencyKey: buildRunIdempotencyKey(
                config,
                active.claim.task.taskId,
                active.claim.leaseGeneration,
              ),
              assertCurrent: () => {
                if (ctx.scheduler.signal.aborted || Date.now() >= active.claim.leaseUntil) {
                  throw new Error("Executor Lease is no longer current at run admission.");
                }
              },
            });
          } catch (error) {
            await markUnknown(active, safeReason(error));
            return;
          }
          runId = run.runId;
          if (typeof runId !== "string" || runId.length < 1 || runId.length > 160) {
            await markUnknown(active, "OPENCLAW_RUN_ID_INVALID");
            return;
          }
          active = { ...active, runId };
          await saveActive(active);
        }

        if (active.startedAt && Date.now() - active.startedAt > config.maxTaskDurationMs) {
          await markUnknown(active, "EXECUTOR_RUN_DEADLINE_UNCERTAIN");
          return;
        }

        let waited;
        try {
          waited = await api.runtime.subagent.waitForRun({
            runId,
            timeoutMs: config.heartbeatIntervalMs,
          });
        } catch (error) {
          await markUnknown(active, safeReason(error));
          return;
        }

        if (ctx.scheduler.signal.aborted) {
          await markUnknown(active, "GATEWAY_SERVICE_STOPPING");
          return;
        }
        if (waited.retryableTransportError === true || waited.status === "timeout") {
          await markUnknown(active, "OPENCLAW_RUN_OUTCOME_UNCERTAIN");
          return;
        }
        if (waited.status === "pending") {
          try {
            const renewed = await client.renew({
              taskId: active.claim.task.taskId,
              leaseGeneration: active.claim.leaseGeneration,
            }, ctx.scheduler.signal);
            const leaseUntil = assertRenewResponse(renewed, active.claim.leaseGeneration);
            await saveActive({
              ...active,
              claim: { ...active.claim, leaseUntil },
            });
          } catch (error) {
            await markUnknown(active, safeReason(error));
          }
          return;
        }

        const success = waited.status === "ok";
        const rawSummary = success
          ? waited.terminalReply?.disposition === "visible"
            ? waited.terminalReply.text
            : "Agent run settled without a visible text reply."
          : typeof waited.error === "string" ? waited.error : "Agent run failed.";
        const summary = sanitizeExecutionSummary(rawSummary);
        const finalization: Finalization = {
          outcome: success ? "success" : "failed",
          runId,
          resultDigest: sha256Hex(summary),
          summary,
        };
        active = { ...active, status: "FINALIZATION_PENDING", finalization };
        await saveActive(active);
        await finalize(active);
      };

      const processOne = async () => {
        if (busy || ctx.scheduler.signal.aborted) return;
        busy = true;
        try {
          const stored = await store.lookup(ACTIVE_KEY);
          const active = stored?.active;
          if (active) {
            await processActive(active);
            return;
          }

          let claimOperation = await store.lookup(CLAIM_OPERATION_KEY);
          if (!claimOperation?.claimOperationId) {
            const candidate = crypto.randomUUID();
            const created = await store.registerIfAbsent(
              CLAIM_OPERATION_KEY,
              { claimOperationId: candidate },
            );
            claimOperation = created
              ? { claimOperationId: candidate }
              : await store.lookup(CLAIM_OPERATION_KEY);
          }
          const claimOperationId = claimOperation?.claimOperationId;
          if (typeof claimOperationId !== "string") {
            throw new Error("Durable claim operation identity is unavailable.");
          }

          let raw;
          try {
            raw = await client.claim(claimOperationId, ctx.scheduler.signal);
          } catch (error) {
            ctx.logger.warn("Master Brain claim acknowledgement is uncertain; reusing the same operation ID", {
              executorId: config.executorId,
              reason: safeReason(error),
            });
            return;
          }
          const parsed = parseClaimResponse(raw, config, claimOperationId);
          if (!parsed.claimed) {
            if (parsed.reason === "NO_TASK_AVAILABLE") {
              await store.delete(CLAIM_OPERATION_KEY);
            } else {
              ctx.logger.warn("Master Brain claim was refused; retaining operation identity", {
                executorId: config.executorId,
                reason: parsed.reason,
              });
            }
            return;
          }

          const receipt = parsed.receipt;
          const sessionKey = buildTaskSessionKey(config, receipt.task.taskId, receipt.leaseGeneration);
          const next: ActiveExecution = {
            status: "CLAIMED",
            claim: receipt,
            sessionKey,
          };
          const inserted = await store.registerIfAbsent(ACTIVE_KEY, { active: next });
          if (!inserted) {
            ctx.logger.warn("Another invocation already owns the active Executor state", {
              executorId: config.executorId,
              taskId: receipt.task.taskId,
            });
            return;
          }
          await store.delete(CLAIM_OPERATION_KEY);
          await processActive(next);
        } catch (error) {
          ctx.logger.warn("Master Brain Executor cycle failed closed", {
            executorId: config.executorId,
            tenantId: config.tenantId,
            projectId: config.projectId,
            reason: safeReason(error),
          });
        } finally {
          busy = false;
        }
      };

      ctx.scheduler.schedule({
        id: "master-brain-executor-poll",
        delayMs: 0,
        everyMs: Math.min(config.pollIntervalMs, config.heartbeatIntervalMs),
        run: processOne,
      });
      ctx.logger.info("Master Brain Executor service started", {
        executorId: config.executorId,
        tenantId: config.tenantId,
        projectId: config.projectId,
        pollIntervalMs: config.pollIntervalMs,
      });
    },
  };
}
