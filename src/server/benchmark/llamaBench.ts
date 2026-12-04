import { posix } from "node:path";
import { z } from "zod";
import { LLAMA_REGISTRY } from "@/core/images";
import { cacheTypeSchema } from "@/core/schemas";
import type { DockerAdapter } from "../adapters/types";

export const llamaBenchParamsSchema = z.strictObject({
  p: z.number().int().min(0).max(32768).default(512),
  n: z.number().int().min(0).max(2048).default(128),
  r: z.number().int().min(1).max(5).default(2),
  ngl: z.number().int().min(-1).optional(),
  fa: z.union([z.literal(0), z.literal(1), z.enum(["on", "off", "auto"])]).optional(),
  b: z.number().int().positive().optional(),
  ub: z.number().int().positive().optional(),
  ctk: cacheTypeSchema.optional(),
  ctv: cacheTypeSchema.optional(),
  ts: z.array(z.number().nonnegative().max(1_000_000)).min(1).max(128).optional(),
  sm: z.enum(["none", "layer", "row", "tensor"]).optional(),
}).refine(({ p, n }) => p > 0 || n > 0, { message: "p 和 n 至少有一项大于 0" });

const LLAMA_BENCH_TIMEOUT_MS = 120_000;
const resultSchema = z.array(z.record(z.string(), z.unknown())).nonempty();

export async function runLlamaBench(
  adapter: Pick<DockerAdapter, "runOneShot">,
  target: { image: string; gpu: string; modelsHostPath: string; modelFile: string },
  input: unknown,
) {
  const params = llamaBenchParamsSchema.parse(input);
  if (!posix.isAbsolute(target.modelsHostPath)) throw new Error("models 宿主机路径未解析");
  if (posix.isAbsolute(target.modelFile) || target.modelFile.split("/").includes("..") || !target.modelFile.endsWith(".gguf")) {
    throw new Error("llama-bench 模型路径必须位于 /models 内");
  }

  const stockImage = `${LLAMA_REGISTRY}:server`;
  const image = target.image === stockImage || target.image.startsWith(`${stockImage}-`)
    ? `${LLAMA_REGISTRY}:full${target.image.slice(stockImage.length)}`
    : target.image;
  const { fa, ts } = params;
  const flags = { ...params, fa: fa === 0 ? "off" : fa === 1 ? "on" : fa, ts: ts?.join("/") };
  const args = ["-m", posix.join("/models", target.modelFile)];
  for (const [key, value] of Object.entries(flags)) {
    if (value !== undefined) args.push(`-${key}`, String(value));
  }
  args.push("-o", "json");
  const { exitCode, stdout, stderr, timedOut } = await adapter.runOneShot({
    image, gpu: target.gpu, modelsHostPath: target.modelsHostPath, args, timeoutMs: LLAMA_BENCH_TIMEOUT_MS,
  });
  const output = { params, image, exitCode, timedOut, stderr: stderr.slice(-4096) };
  if (timedOut || exitCode !== 0) return { ...output, results: [] };

  const parsed = resultSchema.safeParse(JSON.parse(stdout));
  if (!parsed.success) throw new Error("llama-bench 未返回 JSON 结果数组");
  return { ...output, results: parsed.data };
}
