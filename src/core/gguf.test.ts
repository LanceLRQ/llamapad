import { describe, expect, it } from "vitest";
import { bufferReader, parseGguf, GGUF_INTEREST } from "./gguf";
import { buildGguf } from "./gguf.testkit";

describe("parseGguf", () => {
  it("解析 architecture / block_count / context_length / file_type", async () => {
    const buf = buildGguf([
      ["general.architecture", { t: 8, v: "llama" }],
      ["general.file_type", { t: 4, v: 15 }],
      ["llama.block_count", { t: 4, v: 32 }],
      ["llama.context_length", { t: 4, v: 8192 }],
    ]);
    const meta = await parseGguf(bufferReader(buf));
    expect(meta).toEqual({
      version: 3, architecture: "llama", blockCount: 32, tensorCount: 0, splitTensorsTotal: null,
      nextnPredictLayers: null, contextLength: 8192, fileType: 15, chatTemplate: null, truncated: false,
      isLoraAdapter: false,
      embeddingLength: null, headCount: null, headCountKv: null, keyLength: null, valueLength: null,
      expertCount: null, expertUsedCount: null,
    });
  });

  it("读取所属架构的注意力维度和专家数", async () => {
    const meta = await parseGguf(bufferReader(buildGguf([
      ["llama.attention.head_count", { t: 4, v: 64 }],
      ["general.architecture", { t: 8, v: "qwen3moe" }],
      ["qwen3moe.embedding_length", { t: 4, v: 2048 }],
      ["qwen3moe.attention.head_count", { t: 4, v: 32 }],
      ["qwen3moe.attention.head_count_kv", { t: 4, v: 4 }],
      ["qwen3moe.attention.key_length", { t: 4, v: 80 }],
      ["qwen3moe.attention.value_length", { t: 4, v: 96 }],
      ["qwen3moe.expert_count", { t: 4, v: 128 }],
      ["qwen3moe.expert_used_count", { t: 4, v: 8 }],
    ])));
    expect(meta).toMatchObject({
      embeddingLength: 2048, headCount: 32, headCountKv: 4, keyLength: 80, valueLength: 96,
      expertCount: 128, expertUsedCount: 8,
    });
  });

  it("跳过巨大的 tokenizer 数组与非关心 blob 而不解析其内容", async () => {
    // 两种典型巨型值：变长 STRING 数组（每元素必读 8 字节长度头才能定位下一个）
    // 与单个大 blob（读 8 字节长度头后整段跳过，此处用非关心键，与下面「关心键
    // 整体读入」的 tokenizer.chat_template 场景区分开）。前者的长度头开销与短
    // token 的内容长度同量级，单独用它衡量跳值效果分辨率不够，故与 blob 组合断言。
    const tokens = Array.from({ length: 5000 }, (_, i) => `tok_${i}`);
    const blob = "x".repeat(200_000);
    const buf = buildGguf([
      ["tokenizer.ggml.tokens", { t: 9, v: [8, tokens] }],
      ["general.notes", { t: 8, v: blob }],
      [GGUF_INTEREST.architecture, { t: 8, v: "qwen2" }],
      [`qwen2${GGUF_INTEREST.blockCountSuffix}`, { t: 10, v: 64 }],
    ]);
    const reader = bufferReader(buf);
    const meta = await parseGguf(reader);
    expect(meta.architecture).toBe("qwen2");
    expect(meta.blockCount).toBe(64);
    // 跳值生效：20 万字节的 blob 内容一字节未读，词表只读了各元素的长度头
    expect(reader.bytesRead()).toBeLessThan(buf.length / 2);
    expect(reader.bytesRead()).toBeLessThan(45_000);
  });

  it("tokenizer.chat_template 是关心键，近 10KB 的 jinja 源码整体读出而非跳过", async () => {
    // 量级贴近真实模板（近 10KB），验证扫描预算（16MB）足够容纳，不会被误判 truncated
    const template = "{%- if reasoning_effort is defined %}\n".repeat(250); // ~9.7KB
    const buf = buildGguf([
      [GGUF_INTEREST.architecture, { t: 8, v: "qwen3" }],
      [GGUF_INTEREST.chatTemplate, { t: 8, v: template }],
    ]);
    const meta = await parseGguf(bufferReader(buf));
    expect(meta.chatTemplate).toBe(template);
    expect(meta.truncated).toBe(false);
  });

  it("整数宽度不固定：block_count 为 U64 / context_length 为 U32 都能读", async () => {
    const buf = buildGguf([
      ["general.architecture", { t: 8, v: "llama" }],
      ["llama.block_count", { t: 10, v: 80 }],
      ["llama.context_length", { t: 4, v: 131072 }],
    ]);
    const meta = await parseGguf(bufferReader(buf));
    expect(meta.blockCount).toBe(80);
    expect(meta.contextLength).toBe(131072);
  });

  it("magic 不匹配抛 GgufError", async () => {
    const bad = Buffer.concat([Buffer.from("XXXX", "ascii"), Buffer.alloc(20)]);
    await expect(parseGguf(bufferReader(bad))).rejects.toThrow(/不是 GGUF/);
  });

  it("超出扫描预算时标记 truncated 而非抛错", async () => {
    const many = Array.from({ length: 400 }, (_, i) =>
      [`pad.key_${i}`, { t: 8, v: "x".repeat(400) }] as [string, { t: number; v: unknown }]);
    const buf = buildGguf([...many, ["general.architecture", { t: 8, v: "llama" }]]);
    const meta = await parseGguf(bufferReader(buf), { maxScanBytes: 4096 });
    expect(meta.truncated).toBe(true);
    expect(meta.architecture).toBeNull();
  });

  it("缺失的键返回 null 而非报错", async () => {
    const buf = buildGguf([["general.architecture", { t: 8, v: "gemma" }]]);
    const meta = await parseGguf(bufferReader(buf));
    expect(meta).toMatchObject({
      architecture: "gemma", blockCount: null, contextLength: null, fileType: null, chatTemplate: null,
    });
  });

  it("解析出 tensorCount 与 nextnPredictLayers（MTP 判定的两个依据）", async () => {
    const buf = buildGguf(
      [
        ["general.architecture", { t: 8, v: "qwen35" }],
        ["qwen35.block_count", { t: 4, v: 65 }],
        ["qwen35.nextn_predict_layers", { t: 4, v: 1 }],
      ],
      { tensorCount: 18 },
    );
    const meta = await parseGguf(bufferReader(buf));
    expect(meta.tensorCount).toBe(18);
    expect(meta.nextnPredictLayers).toBe(1);
  });

  it("没有 nextn 键时该字段为 null，不影响其余解析", async () => {
    const buf = buildGguf(
      [
        ["general.architecture", { t: 8, v: "qwen35" }],
        ["qwen35.block_count", { t: 4, v: 64 }],
      ],
      { tensorCount: 851 },
    );
    const meta = await parseGguf(bufferReader(buf));
    expect(meta.nextnPredictLayers).toBeNull();
    expect(meta.blockCount).toBe(64);
  });

  it("解析出 split.tensors.count（分片模型的全部分片张量总数，见 lib/mtp-kind.ts）", async () => {
    const buf = buildGguf(
      [
        ["general.architecture", { t: 8, v: "glm-dsa" }],
        ["glm-dsa.block_count", { t: 4, v: 79 }],
        [GGUF_INTEREST.splitTensorsCount, { t: 10, v: 1809 }],
      ],
      { tensorCount: 95 },
    );
    const meta = await parseGguf(bufferReader(buf));
    expect(meta.tensorCount).toBe(95); // 本片计数原样保留
    expect(meta.splitTensorsTotal).toBe(1809); // 全部分片总数单独解出
  });

  it("非分片文件没有 split.tensors.count 键，该字段为 null", async () => {
    const buf = buildGguf([["general.architecture", { t: 8, v: "llama" }]]);
    const meta = await parseGguf(bufferReader(buf));
    expect(meta.splitTensorsTotal).toBeNull();
  });
});
