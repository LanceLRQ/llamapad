import { setTimeout as sleep } from "node:timers/promises";
import { getLogStore, getRuntimeService, getSharedDockerAdapter } from "@/server/locators";
import { probeReady } from "@/server/readiness";
import type { RuntimeActionOptions } from "@/server/runtime";
import { McpToolError } from "./context";

function summarizeLogs(lines: string[]) {
  return {
    lines,
    offload: lines.filter((line) => /offload|layers?\s+(?:to|on)\s+(?:the\s+)?gpu/i.test(line)),
    memory: lines.filter((line) => /\bvram\b|\b(?:gpu|cuda\d*|vulkan\d*|metal)\b.*(?:memory|buffer|mib|gib)|kv\s+(?:cache|buffer)/i.test(line)),
    errors: lines.filter((line) => /\berror\b|\bfail(?:ed|ure)?\b|out of memory|\boom\b|\bfatal\b/i.test(line)),
  };
}

export async function controlModel(
  name: string, action: "start" | "stop" | "restart",
  options: RuntimeActionOptions & { waitReady?: boolean; readyTimeoutSec?: number },
  signal: AbortSignal,
) {
  const runtime = getRuntimeService();
  const { waitReady, readyTimeoutSec = 120, ...drainOptions } = options;
  if (action === "stop") {
    return { name, action, drain: await runtime.stopModel(name, drainOptions) };
  }

  let started: Awaited<ReturnType<typeof runtime.startModel>>;
  try {
    started = await (action === "start" ? runtime.startModel(name, drainOptions) : runtime.restartModel(name, drainOptions));
  } catch (error) {
    if (!waitReady) throw error;
    const message = error instanceof Error ? error.message : String(error);
    // Docker's startup-exit check attaches the captured tail even after AutoRemove.
    const attached = /^容器启动即退出[^:]*: ([\s\S]*)$/.exec(message);
    throw new McpToolError(attached ? message.slice(0, message.indexOf(":")) : message, {
      name, action, ready: false, readiness: "start_failed",
      startupLogs: summarizeLogs(attached ? attached[1].split(/\r?\n/).filter(Boolean).slice(-30) : []),
    });
  }
  if (!waitReady) return { name, action, ...started };

  const adapter = getSharedDockerAdapter();
  const done = new AbortController();
  const pollSignal = AbortSignal.any([signal, done.signal]);
  let container: string | undefined;
  let hostPort: number | null = null;
  async function poll() {
    while (!pollSignal.aborted) {
      const live = await adapter.status(started.id);
      if (live?.state !== "running") return "container_exited" as const;
      container = live.name;
      const status = await runtime.getRuntimeStatus();
      hostPort = status.models.find((entry) => entry.model === name && entry.container === live.name)?.hostPort ?? null;
      if (hostPort !== null && await probeReady(hostPort)) return "ready" as const;
      await sleep(2_000, undefined, { signal: pollSignal });
    }
    return "cancelled" as const;
  }

  let readiness: "ready" | "container_exited" | "timeout" | "cancelled" | "probe_failed";
  try {
    readiness = await Promise.race([
      poll(),
      sleep(readyTimeoutSec * 1000, "timeout" as const, { signal: pollSignal }),
    ]);
  } catch {
    readiness = signal.aborted ? "cancelled" : "probe_failed";
  } finally {
    done.abort();
  }

  const tail = await adapter.logs(started.id, 30).catch(() => "");
  const lines = tail ? tail.split(/\r?\n/).filter(Boolean).slice(-30)
    : container ? await getLogStore().tail(container, 30).catch(() => []) : [];
  const result = { name, action, ...started, hostPort, ready: readiness === "ready", readiness, startupLogs: summarizeLogs(lines) };
  if (!result.ready) throw new McpToolError(`模型未就绪: ${readiness}`, result);
  return result;
}
