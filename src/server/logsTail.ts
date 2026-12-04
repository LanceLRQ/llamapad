import { mergeConfig } from "@/core/config";
import { MAX_LOG_TAIL_LINES, type LogsTailQuery } from "@/lib/logs-tail";
import type { DockerAdapter } from "./adapters/types";
import type { LogStore } from "./logStore";
import type { ModelRepo } from "./repo/models";
import type { RuntimeService } from "./runtime";

interface LogsTailDeps {
  runtime: Pick<RuntimeService, "getRuntimeStatus">;
  models: Pick<ModelRepo, "getModel" | "getDefaultConfig">;
  adapter: Pick<DockerAdapter, "logs">;
  logStore: Pick<LogStore, "tail">;
}

export interface LogsTailResult {
  model: string | null;
  container: string | null;
  source: "live" | "archive" | "none";
  lines: string[];
  totalMatched: number;
  truncated: boolean;
}

export async function readLogsTail(
  query: LogsTailQuery,
  { runtime, models, adapter, logStore }: LogsTailDeps,
): Promise<LogsTailResult> {
  const status = await runtime.getRuntimeStatus();
  const model = query.model ?? status.defaultModel;
  const running = status.models.find((info) => info.model === model);
  let container = running?.container ?? null;
  if (container === null && model !== null) {
    const configured = models.getModel(model);
    if (configured) {
      container = mergeConfig(models.getDefaultConfig(), configured.overrides).docker.container_name;
    }
  }
  if (container === null) {
    return { model, container, source: "none", lines: [], totalMatched: 0, truncated: false };
  }

  // 筛选时多读一个有上限的窗口，额外一行用于判断匹配结果是否被截断。
  const fetchLines = (query.matches === null ? query.tail : MAX_LOG_TAIL_LINES) + 1;
  const fetched = running
    ? (await adapter.logs(container, fetchLines)).split(/\r?\n/).filter((line) => line.length > 0)
    : await logStore.tail(container, fetchLines);
  const matched = query.matches === null ? fetched : fetched.filter(query.matches);
  return {
    model,
    container,
    source: fetched.length === 0 ? "none" : running ? "live" : "archive",
    lines: matched.slice(-query.tail),
    totalMatched: matched.length,
    truncated: matched.length > query.tail,
  };
}
