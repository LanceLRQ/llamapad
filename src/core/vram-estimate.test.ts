import { describe, expect, it } from "vitest";
import { estimateVramUsage } from "./vram-estimate";

const mib = 1024 ** 2;
const ggufMeta = {
  architecture: "llama", blockCount: 31, contextLength: 4096, embeddingLength: 4096, headCount: 32, headCountKv: 8,
  keyLength: 64, valueLength: null, expertCount: null,
};
const server = {
  gpu_layers: 16, ctx_size: 4096, batch_size: 512, ubatch_size: 128,
  cache_type_k: "q8_0", cache_type_v: "q4_0",
} as const;

describe("estimateVramUsage", () => {
  it("按层分配权重并独立计算 K、V 的宽度和精度", () => {
    const result = estimateVramUsage({
      fileSizeBytes: 4096 * mib, mmprojSizeBytes: 256 * mib, draftSizeBytes: 64 * mib, ggufMeta, server,
    });
    expect(result.weightsMib).toBe(2368);
    expect(result.kvCacheMib).toBeCloseTo(69.76);
    expect(result.overheadMib).toBeGreaterThan(512);
    expect(result.totalMib).toBeCloseTo(2368 + 69.76 + result.overheadMib);
    expect(result.confidence).toBe("high");
  });

  it("区分输出层权重与 KV 层，并使用 GGUF 原生上下文", () => {
    const result = estimateVramUsage({
      fileSizeBytes: 4096 * mib, ggufMeta, gpuLayers: 999,
      server: { ...server, ctx_size: 0, cache_type_k: "f16", cache_type_v: "f16" },
    });
    expect(result.weightsMib).toBe(4096);
    expect(result.kvCacheMib).toBe(372);
  });

  it("CPU 模式显存为零，模型结构缺失时标记低可信度", () => {
    expect(estimateVramUsage({ fileSizeBytes: 4096 * mib, ggufMeta: null, server, gpuLayers: 0 }))
      .toMatchObject({ weightsMib: 0, kvCacheMib: 0, overheadMib: 0, totalMib: 0 });
    expect(estimateVramUsage({ fileSizeBytes: 4096 * mib, ggufMeta: null, server }))
      .toMatchObject({ weightsMib: 4096, confidence: "low", notes: expect.arrayContaining([expect.any(String)]) });
  });

  it("主模型全在 CPU 时仍为启用 GPU 的 mmproj 预留权重", () => {
    const result = estimateVramUsage({
      fileSizeBytes: 4096 * mib, mmprojSizeBytes: 256 * mib, ggufMeta, server, gpuLayers: 0,
    });
    expect(result).toMatchObject({ weightsMib: 256, kvCacheMib: 0 });
    expect(result.totalMib).toBeGreaterThan(256);
  });

  it("混合注意力架构的统一 KV 预算降低可信度", () => {
    const result = estimateVramUsage({
      fileSizeBytes: 4096 * mib, ggufMeta: { ...ggufMeta, architecture: "qwen35" }, server,
    });
    expect(result.confidence).toBe("low");
    expect(result.notes).toContain("混合注意力架构按普通注意力层估算 KV Cache");
  });
});
