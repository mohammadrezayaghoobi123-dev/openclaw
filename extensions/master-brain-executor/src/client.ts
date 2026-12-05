import type { ExecutorConfig } from "./protocol.js";

const MAX_RESPONSE_BYTES = 64 * 1024;

export class ExecutorApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super("Master Brain Executor API request failed (" + code + ").");
  }
}

async function readBoundedJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error("Executor API response body is missing.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error("Executor API response exceeds the size limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

export function createExecutorApiClient(config: ExecutorConfig) {
  async function post(path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const url = new URL(path, config.endpoint.replace(/\/$/, "") + "/");
    if (url.protocol !== "https:" || url.origin !== new URL(config.endpoint).origin) {
      throw new Error("Executor API route escaped the configured HTTPS origin.");
    }
    const response = await fetch(url, {
      method: "POST",
      headers: {
        accept: "application/json",
        authorization: "Bearer " + config.token,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal,
    });
    let payload: unknown;
    try {
      payload = await readBoundedJson(response);
    } catch (error) {
      if (!response.ok) {
        throw new ExecutorApiError(response.status, "INVALID_ERROR_RESPONSE");
      }
      throw error;
    }
    if (!response.ok) {
      const record = payload !== null && typeof payload === "object" && !Array.isArray(payload)
        ? payload as Record<string, unknown>
        : {};
      const nested = record.error !== null && typeof record.error === "object" && !Array.isArray(record.error)
        ? record.error as Record<string, unknown>
        : {};
      const code = typeof nested.code === "string" && /^[A-Z0-9_]{1,64}$/.test(nested.code)
        ? nested.code
        : "REQUEST_REJECTED";
      throw new ExecutorApiError(response.status, code);
    }
    return payload;
  }

  return {
    claim: (claimOperationId: string, signal?: AbortSignal) =>
      post("executor/v1/claim", { claimOperationId }, signal),
    start: (input: { taskId: string; leaseGeneration: number; expectedVersion: number; claimOperationId: string }, signal?: AbortSignal) =>
      post("executor/v1/start", input, signal),
    renew: (input: { taskId: string; leaseGeneration: number }, signal?: AbortSignal) =>
      post("executor/v1/renew", input, signal),
    verify: (input: {
      taskId: string;
      leaseGeneration: number;
      expectedVersion: number;
      runId: string;
      resultDigest: string;
      summary: string;
      outcome: "success" | "failed";
    }, signal?: AbortSignal) => post("executor/v1/verify", input, signal),
  };
}
