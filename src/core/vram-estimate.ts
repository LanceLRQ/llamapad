import type { GgufMeta } from "./gguf";
import type { ServerConfig } from "./schemas";

const MIB = 1024 ** 2;
const CACHE_BYTES: Record<ServerConfig["cache_type_k"], number> = {
  f16: 2, q8_0: 1.06, q8_k: 1.06, q6_k: 0.82, q5_0: 0.69, q5_k: 0.69, q4_0: 0.56, q4_k: 0.56,
};

export interface VramEstimate {
  weightsMib: number;
  kvCacheMib: number;
  overheadMib: number;
  totalMib: number;
  confidence: "high" | "medium" | "low";
  notes: string[];
}

export function estimateVramUsage({
  fileSizeBytes, mmprojSizeBytes = 0, draftSizeBytes = 0, ggufMeta, server, gpuLayers = server.gpu_layers,
}: {
  fileSizeBytes: number;
  mmprojSizeBytes?: number;
  draftSizeBytes?: number;
  ggufMeta: Pick<GgufMeta, "architecture" | "blockCount" | "contextLength" | "embeddingLength" | "headCount" |
    "headCountKv" | "keyLength" | "valueLength" | "expertCount"> | null;
  server: Pick<ServerConfig, "gpu_layers" | "ctx_size" | "batch_size" | "ubatch_size" | "cache_type_k" | "cache_type_v">;
  gpuLayers?: number;
}): VramEstimate {
  const offloaded = Math.max(0, gpuLayers);
  if (offloaded === 0 && mmprojSizeBytes === 0 && draftSizeBytes === 0) {
    return { weightsMib: 0, kvCacheMib: 0, overheadMib: 0, totalMib: 0, confidence: "high", notes: [] };
  }

  const notes: string[] = [];
  const blockCount = Math.max(0, ggufMeta?.blockCount ?? 0);
  const embedding = Math.max(0, ggufMeta?.embeddingLength ?? 0);
  const headCount = Math.max(0, ggufMeta?.headCount ?? 0);
  const kvHeads = Math.max(0, ggufMeta?.headCountKv ?? headCount);
  const headDim = headCount > 0 ? embedding / headCount : 0;
  const keyLength = Math.max(0, ggufMeta?.keyLength ?? headDim);
  const valueLength = Math.max(0, ggufMeta?.valueLength ?? headDim);
  const nativeCtx = Math.max(0, ggufMeta?.contextLength ?? 0);
  const ctxSize = server.ctx_size || nativeCtx || 4096;

  const ratio = offloaded === 0 ? 0 : blockCount > 0 ? Math.min(1, offloaded / (blockCount + 1)) : 1;
  const weightsMib = (fileSizeBytes * ratio + mmprojSizeBytes + draftSizeBytes) / MIB;
  const kvCacheMib = Math.min(blockCount, offloaded) * ctxSize * kvHeads *
    (keyLength * CACHE_BYTES[server.cache_type_k] + valueLength * CACHE_BYTES[server.cache_type_v]) / MIB;
  const runtimeMib = (ggufMeta?.expertCount ?? 0) > 1 ? 1024 : 512;
  const batchMib = (server.batch_size * 4 + Math.min(server.batch_size, server.ubatch_size) * 8) *
    (embedding || 4096) / MIB;
  const overheadMib = runtimeMib + batchMib;

  const hybrid = offloaded > 0 && /^(qwen3next|qwen35|qwen35moe)$/.test(ggufMeta?.architecture ?? "");
  const missingKv = offloaded > 0 && (blockCount <= 0 || kvHeads <= 0 || keyLength <= 0 || valueLength <= 0);
  const missingWeights = offloaded > 0 && fileSizeBytes <= 0;
  const inferredCtx = offloaded > 0 && !server.ctx_size && !nativeCtx;
  const inferredKvHeads = offloaded > 0 && ggufMeta?.headCountKv == null && headCount > 0;
  if (missingWeights) notes.push("主模型文件大小未知");
  if (offloaded > 0 && blockCount <= 0) notes.push("缺少模型层数，权重按全量计入");
  if (missingKv) notes.push("缺少 KV Cache 维度，预算未计入完整的 KV Cache");
  if (inferredCtx) notes.push("缺少原生上下文长度，按 4096 token 估算");
  if (inferredKvHeads) notes.push("以注意力头数估算 KV 头数");
  if (hybrid) notes.push("混合注意力架构按普通注意力层估算 KV Cache");
  if (mmprojSizeBytes || draftSizeBytes) notes.push("mmproj 和启用的 draft 权重按全量计入");

  const confidence = missingWeights || missingKv || hybrid ? "low" : inferredCtx || inferredKvHeads ? "medium" : "high";
  return { weightsMib, kvCacheMib, overheadMib, totalMib: weightsMib + kvCacheMib + overheadMib, confidence, notes };
}
