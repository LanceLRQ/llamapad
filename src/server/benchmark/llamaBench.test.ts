import { describe, expect, it, vi } from "vitest";
import type { OneShotContainerSpec } from "../adapters/types";
import { runLlamaBench } from "./llamaBench";

const model = {
  image: "ghcr.io/ggml-org/llama.cpp:server-cuda",
  gpu: "device=0,2",
  modelsHostPath: "/srv/models",
  modelFile: "ns/model-00001-of-00002.gguf",
};

describe("llama-bench", () => {
  it("使用包含 llama-bench 的同后端镜像并将结构化参数映射为固定参数数组", async () => {
    const runOneShot = vi.fn(async (_spec: OneShotContainerSpec) => ({
      stdout: '[{"avg_ts":121.5,"n_prompt":512},{"avg_ts":40,"n_gen":128}]', stderr: "", exitCode: 0, timedOut: false,
    }));
    const result = await runLlamaBench({ runOneShot }, model, {
      p: 512, n: 128, r: 2, ngl: 40, fa: 1, b: 512, ub: 128, ctk: "q8_0", ctv: "f16", ts: [2, 1], sm: "layer",
    });
    expect(runOneShot).toHaveBeenCalledWith({
      image: "ghcr.io/ggml-org/llama.cpp:full-cuda", gpu: "device=0,2", modelsHostPath: "/srv/models",
      args: [
        "-m", "/models/ns/model-00001-of-00002.gguf", "-p", "512", "-n", "128", "-r", "2", "-ngl", "40",
        "-fa", "on", "-b", "512", "-ub", "128", "-ctk", "q8_0", "-ctv", "f16", "-ts", "2/1", "-sm", "layer", "-o", "json",
      ],
      timeoutMs: 120000,
    });
    expect(result.results).toEqual([{ avg_ts: 121.5, n_prompt: 512 }, { avg_ts: 40, n_gen: 128 }]);
  });

  it("拒绝未经验证的 CLI 参数和越界文件路径", async () => {
    const runOneShot = vi.fn();
    await expect(runLlamaBench({ runOneShot }, model, { p: "512 --n-gpu-layers 99" })).rejects.toThrow();
    await expect(runLlamaBench({ runOneShot }, model, { args: ["-m", "/etc/passwd"] })).rejects.toThrow();
    await expect(runLlamaBench({ runOneShot }, { ...model, modelFile: "../other.gguf" }, {})).rejects.toThrow();
    expect(runOneShot).not.toHaveBeenCalled();
  });

  it("保留退出码和超时信息，成功输出必须是 JSON 结果数组", async () => {
    const runOneShot = vi.fn()
      .mockResolvedValueOnce({ stdout: "[", stderr: "killed", exitCode: 137, timedOut: true })
      .mockResolvedValueOnce({ stdout: '{"avg_ts":4}', stderr: "", exitCode: 0, timedOut: false });
    await expect(runLlamaBench({ runOneShot }, model, {})).resolves.toMatchObject({
      exitCode: 137, timedOut: true, results: [], stderr: "killed",
    });
    await expect(runLlamaBench({ runOneShot }, model, {})).rejects.toThrow(/JSON/);
  });
});
