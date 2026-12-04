import type Database from "better-sqlite3";
import { z } from "zod";
import { EXTRA_GROUPS, EXTRA_PARAMS, searchExtraParams } from "@/core/extra-params";
import { MAX_LOG_TAIL_LINES } from "@/lib/logs-tail";
import { probeBusy } from "@/server/drain";
import {
  getHardwareProbe, getLogStore, getMetricsCollector, getMetricsStore, getPanelModelsRoot,
  getRuntimeService, getSharedDockerAdapter, getUpstreamMonitor,
} from "@/server/locators";
import { readLogsTail } from "@/server/logsTail";
import {
  CONTAINER_STAT_METRICS, GPU_STAT_METRICS, HOST_STAT_METRICS, overlayLatestSamples,
  pickLatestSamples, STATS_LOOKBACK_MS, sumGpuTotals,
} from "@/server/metrics/latest";
import { buildWindowPayload, RANGE_DEFS } from "@/server/metrics/window";
import { decorateModels, decorateRuntimeStatus } from "@/server/modelsView";
import { effectiveDefault, loadRelayContext } from "@/server/relayRouting";
import { createModelRepo } from "@/server/repo/models";
import { McpToolError, readAnnotations, type McpContext } from "../context";
import { getDoctorReport } from "../doctor";
import { inspectModel } from "../model-inspect";

const targetSchema = z.enum(["all", "gpu", "host", "container"]);
const rangeSchema = z.enum(["now", "30m", "2h", "24h"]);

export function getMetricsSnapshot(
  target: z.infer<typeof targetSchema> = "all", range: z.infer<typeof rangeSchema> = "now",
) {
  const collector = getMetricsCollector();
  const store = getMetricsStore();
  const now = Date.now();
  const includes = (group: string) => target === "all" || target === group;
  if (range !== "now") {
    const from = now - RANGE_DEFS[range];
    const window = buildWindowPayload(range, from, store.queryRange(from), "full");
    return {
      ...window,
      target,
      series: Object.fromEntries(Object.entries(window.series).filter(([id]) => {
        const group = id.split(".", 1)[0];
        return includes(group === "infer" ? "container" : group);
      })),
    };
  }
  const queried = store.queryRange(now - STATS_LOOKBACK_MS);
  const fast = collector.latestFastSamples();
  const samples = (ids: Parameters<typeof pickLatestSamples>[1]) =>
    overlayLatestSamples(pickLatestSamples(queried, ids).samples, fast, ids);
  const status = collector.nvidiaStatus();
  const devices = collector.nvidiaDevices();
  return {
    range, target,
    ...(includes("gpu") ? {
      gpu: { status, devices, totals: sumGpuTotals(devices), samples: status === "available" ? samples(GPU_STAT_METRICS) : null },
    } : {}),
    ...(includes("host") ? { host: { ...collector.hostDenominators(), samples: samples(HOST_STAT_METRICS) } } : {}),
    ...(includes("container") ? { container: { cpuCount: collector.lastCpuCount(), samples: samples(CONTAINER_STAT_METRICS) } } : {}),
  };
}

export async function getRuntimeView(db: Database.Database, model?: string, includeBusy = false) {
  const runtime = getRuntimeService();
  const monitor = getUpstreamMonitor();
  const relay = await loadRelayContext(db, runtime, monitor);
  const status = await decorateRuntimeStatus(db, { ...runtime, getRuntimeStatus: async () => relay.status }, undefined, { model });
  const target = effectiveDefault(relay);
  const hostPort = status.running?.hostPort ?? null;
  return {
    ...status,
    defaultModel: target.name,
    defaultTarget: target,
    upstreams: relay.upstreams.map(({ name, displayName, enabled }) => ({
      name, displayName, enabled,
      state: enabled ? monitor.snapshot(name).state : "unknown",
    })),
    ...(includeBusy ? { busy: hostPort === null ? null : await probeBusy(hostPort) } : {}),
  };
}

export async function getModelInspect(db: Database.Database, name: string) {
  const result = await inspectModel(db, name);
  if (!result) throw new McpToolError(`模型不存在: ${name}`);
  return result;
}

export function registerObserveTools({ db, tool }: McpContext): void {
  const read = { scope: "read", annotations: readAnnotations } as const;
  tool("system_get_hardware_profile", {
    ...read,
    description: "Read GPU topology, CPU and memory, disk and container hardware. Refresh bypasses the cached profile.",
    inputSchema: { refresh: z.boolean().optional() },
  }, ({ refresh }) => getHardwareProbe().getProfile({ refresh }));

  tool("system_get_metrics", {
    ...read,
    description: "Get current or historical GPU, host and model-container metrics. Current-only GPU data includes each device.",
    inputSchema: { target: targetSchema.optional(), range: rangeSchema.optional() },
  }, ({ target, range }) => getMetricsSnapshot(target, range));

  tool("system_doctor", {
    ...read, annotations: { ...readAnnotations, openWorldHint: true },
    description: "Check Docker, the models directory, path mapping, GPU, Hugging Face connectivity and disk space.",
    inputSchema: {},
  }, getDoctorReport);

  tool("model_list", {
    ...read,
    description: "List configured models and runtime/file status, optionally filtering by namespace and status.",
    inputSchema: { namespace: z.string().optional(), status: z.string().optional() },
  }, async ({ namespace, status }) => {
    const models = await decorateModels(db, getRuntimeService(), getPanelModelsRoot());
    return { models: models.filter((model) =>
      (namespace === undefined || model.namespace === namespace) && (status === undefined || model.status === status)) };
  });

  tool("model_inspect", {
    ...read,
    description: "Inspect one model's GGUF structure, effective configuration and CLI, VRAM estimate, runtime and tuning history.",
    inputSchema: { name: z.string().min(1) },
  }, ({ name }) => getModelInspect(db, name));

  tool("runtime_status", {
    ...read,
    description: "Read model readiness, startup progress and the effective relay default. Include busy slots for the selected running model.",
    inputSchema: { model: z.string().min(1).optional(), includeBusy: z.boolean().optional() },
  }, ({ model, includeBusy }) => getRuntimeView(db, model, includeBusy));

  tool("model_get_logs", {
    ...read,
    description: "Read recent live or archived logs for a model (default: current local model). Filter is a case-insensitive substring.",
    inputSchema: { model: z.string().min(1).optional(), tail: z.number().int().min(1).max(MAX_LOG_TAIL_LINES).optional(), filter: z.string().optional() },
  }, ({ model, tail = 200, filter }) => {
    const needle = filter?.toLowerCase();
    return readLogsTail({
      model: model ?? null, tail, matches: needle ? (line) => line.toLowerCase().includes(needle) : null,
    }, {
      runtime: getRuntimeService(), models: createModelRepo(db), adapter: getSharedDockerAdapter(), logStore: getLogStore(),
    });
  });

  tool("llama_options_search", {
    ...read,
    description: "Search supported llama-server extra options by key, flag or description.",
    inputSchema: {
      query: z.string().optional(), group: z.enum(EXTRA_GROUPS).optional(),
      limit: z.number().int().min(1).max(EXTRA_PARAMS.length).optional(),
    },
  }, ({ query = "", group, limit = 30 }) => {
    const options = searchExtraParams(query).filter((option) => group === undefined || option.group === group);
    return { total: options.length, options: options.slice(0, limit) };
  });

  tool("events_list", {
    ...read,
    description: "Read recent panel events, optionally filtering by exact event kind.",
    inputSchema: { kind: z.string().min(1).optional(), limit: z.number().int().min(1).max(100).optional() },
  }, ({ kind, limit = 20 }) => ({
    events: kind === undefined
      ? db.prepare("SELECT id, ts, kind, message FROM events ORDER BY ts DESC, id DESC LIMIT ?").all(limit)
      : db.prepare("SELECT id, ts, kind, message FROM events WHERE kind = ? ORDER BY ts DESC, id DESC LIMIT ?").all(kind, limit),
  }));
}
