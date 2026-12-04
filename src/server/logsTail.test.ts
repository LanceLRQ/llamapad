import { describe, expect, it, vi } from "vitest";
import { BUILTIN_DEFAULT_CONFIG } from "@/core/config";
import { readLogsTail } from "./logsTail";
import type { RuntimeStatus } from "./runtime";

const running = { model: "live-model", container: "live-slot-2", hostPort: 18081, startedAt: null };
const stopped = {
  name: "stopped-model", display_name: "Stopped", namespace: "main", gguf_file: "main/demo.gguf",
  overrides: { docker: { container_name: "archived-container" } },
  created_at: "", updated_at: "",
};

function dependencies(status: RuntimeStatus = { running, defaultModel: running.model, models: [running], starting: [] }) {
  return {
    runtime: { getRuntimeStatus: vi.fn().mockResolvedValue(status) },
    models: {
      getModel: vi.fn((name: string) => name === stopped.name ? stopped : null),
      getDefaultConfig: () => BUILTIN_DEFAULT_CONFIG,
    },
    adapter: { logs: vi.fn().mockResolvedValue("old\r\nnew\n") },
    logStore: { tail: vi.fn().mockResolvedValue(["WARNING first", "info", "WARNING last"]) },
  };
}

describe("readLogsTail", () => {
  it("缺省模型使用运行中的默认模型与实际容器名，并返回最后 N 行", async () => {
    const deps = dependencies();
    expect(await readLogsTail({ model: null, tail: 1, matches: null }, deps)).toEqual({
      model: "live-model", container: "live-slot-2", source: "live",
      lines: ["new"], totalMatched: 2, truncated: true,
    });
    expect(deps.adapter.logs).toHaveBeenCalledWith("live-slot-2", 2);
    expect(deps.logStore.tail).not.toHaveBeenCalled();
  });

  it("未运行模型读取生效容器名的归档，先过滤再取最后 N 行", async () => {
    const deps = dependencies();
    expect(await readLogsTail({ model: "stopped-model", tail: 1, matches: (line) => line.startsWith("WARNING") }, deps))
      .toEqual({
        model: "stopped-model", container: "archived-container", source: "archive",
        lines: ["WARNING last"], totalMatched: 2, truncated: true,
      });
    expect(deps.logStore.tail).toHaveBeenCalledWith("archived-container", 2001);
    expect(deps.adapter.logs).not.toHaveBeenCalled();
  });

  it("有日志但无匹配时保留日志来源", async () => {
    const deps = dependencies();
    expect(await readLogsTail({ model: running.model, tail: 10, matches: () => false }, deps))
      .toEqual({ model: running.model, container: running.container, source: "live", lines: [], totalMatched: 0, truncated: false });
  });

  it("目标存在但无归档时返回空，保留模型和容器名", async () => {
    const deps = dependencies();
    deps.logStore.tail.mockResolvedValue([]);
    expect(await readLogsTail({ model: stopped.name, tail: 10, matches: null }, deps))
      .toEqual({ model: stopped.name, container: "archived-container", source: "none", lines: [], totalMatched: 0, truncated: false });
  });

  it("没有默认模型时返回空结果，无需读取日志", async () => {
    const deps = dependencies({ running: null, defaultModel: null, models: [], starting: [] });
    expect(await readLogsTail({ model: null, tail: 10, matches: null }, deps))
      .toEqual({ model: null, container: null, source: "none", lines: [], totalMatched: 0, truncated: false });
    expect(deps.adapter.logs).not.toHaveBeenCalled();
    expect(deps.logStore.tail).not.toHaveBeenCalled();
  });
});
