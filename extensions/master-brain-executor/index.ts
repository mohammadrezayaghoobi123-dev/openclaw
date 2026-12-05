import { Type } from "typebox";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { createMasterBrainExecutorService } from "./src/executor-service.js";
import { parseExecutorConfig } from "./src/protocol.js";

const ConfigSchema = Type.Object({
  enabled: Type.Literal(true),
  endpoint: Type.String({ minLength: 8, maxLength: 512 }),
  executorId: Type.String({ minLength: 1, maxLength: 160 }),
  tenantId: Type.String({ minLength: 1, maxLength: 160 }),
  projectId: Type.String({ minLength: 1, maxLength: 160 }),
  tokenEnv: Type.String({ pattern: "^[A-Z_][A-Z0-9_]*$", maxLength: 80 }),
  agentId: Type.String({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$" }),
  pollIntervalMs: Type.Integer({ minimum: 5000, maximum: 300000 }),
  heartbeatIntervalMs: Type.Integer({ minimum: 10000, maximum: 60000 }),
  maxTaskDurationMs: Type.Integer({ minimum: 60000, maximum: 3600000 }),
});

export default definePluginEntry({
  id: "master-brain-executor",
  name: "Master Brain Executor",
  description: "Tenant-scoped Ledger task execution through OpenClaw's host run admission.",
  configSchema: ConfigSchema,
  register(api) {
    const raw = api.pluginConfig;
    if (!raw || raw.enabled !== true) {
      return;
    }
    try {
      const resolved = parseExecutorConfig(raw, process.env);
      api.registerService(createMasterBrainExecutorService(api, resolved));
      api.logger.info("Master Brain Executor registered", {
        executorId: resolved.executorId,
        tenantId: resolved.tenantId,
        projectId: resolved.projectId,
        agentId: resolved.agentId,
      });
    } catch (error) {
      api.logger.warn("Master Brain Executor was not activated; configuration is invalid", {
        reason: error instanceof Error ? error.message : "invalid_configuration",
      });
    }
  },
});
