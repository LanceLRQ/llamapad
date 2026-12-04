import { z } from "zod";
import type { NvidiaGpuDynamic } from "@/core/hardware";
import { LineSplitter } from "@/core/line-splitter";
import { llamaUpstreamBase } from "../llamaProxy";
import type { FetchLike } from "../readiness";

export const httpProbeParamsSchema = z.strictObject({
  promptTokens: z.number().int().min(64).max(32768).default(512),
  genTokens: z.number().int().min(16).max(2048).default(128),
  concurrency: z.number().int().min(1).max(8).default(1),
  runs: z.number().int().min(1).max(5).default(2),
  timeoutMs: z.number().int().positive().max(2_147_483_647).default(120_000),
});

type ProbeOptions = z.input<typeof httpProbeParamsSchema>;
type GpuSample = Pick<NvidiaGpuDynamic, "memUsedMib" | "tempC" | "powerW">;

interface HttpProbeDeps {
  fetch?: FetchLike;
  now?: () => number;
  sampleGpu?: () => Promise<readonly GpuSample[]>;
}

interface RequestMetrics {
  endpoint: "completion" | "chat_completions";
  promptTokens: number;
  generatedTokens: number;
  promptPerSec: number | null;
  genPerSec: number | null;
  ttftMs: number;
  ttftSource: "stream" | "timings" | "wall";
  wallTimeMs: number;
}

export class ModelBenchmarkBusyError extends Error {
  override name = "ModelBenchmarkBusyError";
}

export class HttpProbeTimeoutError extends Error {}

export function createModelBenchmarkLock() {
  const running = new Set<string>();
  return {
    async run<T>(model: string, benchmark: () => Promise<T>): Promise<T> {
      if (running.has(model)) throw new ModelBenchmarkBusyError(`模型 ${model} 正在压测`);
      running.add(model);
      try {
        return await benchmark();
      } finally {
        running.delete(model);
      }
    },
  };
}

const outputSchema = z.object({
  content: z.string().nullish(),
  reasoning_content: z.string().nullish(),
  tool_calls: z.array(z.unknown()).optional(),
});
const frameSchema = z.object({
  content: z.string().nullish(),
  choices: z.array(z.object({
    delta: outputSchema.optional(), message: outputSchema.optional(), finish_reason: z.string().nullish(),
  })).optional(),
  timings: z.object({
    prompt_n: z.number().nonnegative().optional(),
    predicted_n: z.number().nonnegative().optional(),
    prompt_per_second: z.number().nonnegative().optional(),
    predicted_per_second: z.number().nonnegative().optional(),
    prompt_ms: z.number().nonnegative().optional(),
    predicted_ms: z.number().nonnegative().optional(),
  }).nullish(),
  usage: z.object({
    prompt_tokens: z.number().nonnegative(),
    completion_tokens: z.number().nonnegative(),
  }).nullish(),
  tokens_evaluated: z.number().nonnegative().optional(),
  tokens_predicted: z.number().nonnegative().optional(),
  stop: z.boolean().optional(),
  error: z.unknown().optional(),
});

function summarize(values: Array<number | null>) {
  const sorted = values.filter((value) => value !== null).sort((a, b) => a - b);
  if (!sorted.length) return { avg: null, p50: null, p95: null };
  return {
    avg: sorted.reduce((sum, value) => sum + value, 0) / sorted.length,
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
  };
}

function rate(tokens: number, ms: number): number | null {
  return ms > 0 ? tokens * 1000 / ms : null;
}

async function readMetrics(
  response: Response, endpoint: RequestMetrics["endpoint"], promptTokens: number, now: () => number, started: number,
): Promise<RequestMetrics> {
  let firstToken: number | undefined;
  let outputChars = 0;
  let timings: z.infer<typeof frameSchema>["timings"];
  let usage: z.infer<typeof frameSchema>["usage"];
  let evaluated: number | undefined;
  let predicted: number | undefined;
  let streaming = false;
  let finished = false;

  function consume(raw: unknown) {
    const frame = frameSchema.parse(raw);
    if (frame.error) throw new Error("压测上游返回错误");
    timings = frame.timings ?? timings;
    usage = frame.usage ?? usage;
    evaluated = frame.tokens_evaluated ?? evaluated;
    predicted = frame.tokens_predicted ?? predicted;
    const choice = frame.choices?.[0];
    finished ||= frame.stop === true || choice?.finish_reason != null || frame.usage != null;
    const output = choice?.delta ?? choice?.message;
    const chars = (frame.content?.length ?? 0) + (output?.content?.length ?? 0) +
      (output?.reasoning_content?.length ?? 0) + (output?.tool_calls?.length ?? 0);
    if (chars > 0 && streaming) firstToken ??= now() - started;
    outputChars += chars;
  }

  if (response.body && response.headers.get("content-type")?.includes("text/event-stream")) {
    streaming = true;
    let done = false;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const splitter = new LineSplitter((line) => {
      if (!line.startsWith("data:")) return;
      const data = line.slice(5).trimStart();
      if (data === "[DONE]") done = true;
      else if (data) consume(JSON.parse(data));
    });
    try {
      while (!done) {
        const chunk = await reader.read();
        if (chunk.done) break;
        splitter.push(decoder.decode(chunk.value, { stream: true }));
      }
      splitter.push(decoder.decode());
      splitter.flush();
      if (!done && !finished) throw new Error("压测响应缺少结束帧");
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  } else {
    consume(await response.json());
  }

  const wallTimeMs = now() - started;
  const generatedTokens = timings?.predicted_n ?? usage?.completion_tokens ?? predicted ?? Math.ceil(outputChars / 4);
  const evaluatedTokens = timings?.prompt_n ?? usage?.prompt_tokens ?? evaluated ?? promptTokens;
  const promptMs = timings?.prompt_ms;
  const predictedMs = timings?.predicted_ms;
  const ttftMs = firstToken ?? (promptMs === undefined
    ? wallTimeMs
    : promptMs + (generatedTokens > 0 ? (predictedMs ?? 0) / generatedTokens : 0));
  return {
    endpoint, promptTokens: evaluatedTokens, generatedTokens, wallTimeMs, ttftMs,
    ttftSource: firstToken !== undefined ? "stream" : promptMs !== undefined ? "timings" : "wall",
    promptPerSec: timings?.prompt_per_second ?? rate(evaluatedTokens, promptMs ?? firstToken ?? wallTimeMs),
    genPerSec: timings?.predicted_per_second ?? rate(generatedTokens, predictedMs ??
      (firstToken !== undefined ? wallTimeMs - firstToken : wallTimeMs)),
  };
}

export async function runHttpProbe(
  target: { model: string; hostPort: number }, input: ProbeOptions, deps: HttpProbeDeps = {},
) {
  const params = httpProbeParamsSchema.parse(input);
  const { promptTokens, genTokens, concurrency, runs, timeoutMs } = params;
  const now = deps.now ?? (() => performance.now());
  const fetchImpl = deps.fetch ?? fetch;
  const base = llamaUpstreamBase(target.hostPort);
  const words = "the river moves past quiet stones and reaches the trees before sunrise".split(" ");
  const prompt = Array.from({ length: promptTokens }, (_, index) => words[index % words.length]).join(" ");
  const common = { cache_prompt: false, seed: 42, temperature: 0, stream: true, ignore_eos: true };
  let nativeUnavailable = false;
  const controller = new AbortController();

  async function request(): Promise<RequestMetrics> {
    const send = (path: string, body: object) => fetchImpl(`${base}${path}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...common, ...body }), signal: controller.signal, redirect: "error", cache: "no-store",
    });
    if (!nativeUnavailable) {
      const started = now();
      const response = await send("/completion", { prompt, n_predict: genTokens });
      if (response.ok) return readMetrics(response, "completion", promptTokens, now, started);
      await response.body?.cancel();
      if (![404, 405, 501].includes(response.status)) throw new Error(`/completion 返回 HTTP ${response.status}`);
      nativeUnavailable = true;
    }
    const started = now();
    const response = await send("/v1/chat/completions", {
      model: target.model, messages: [{ role: "user", content: prompt }], max_tokens: genTokens,
      stream_options: { include_usage: true },
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`/v1/chat/completions 返回 HTTP ${response.status}`);
    }
    return readMetrics(response, "chat_completions", promptTokens, now, started);
  }

  const gpuPeaks: GpuSample = { memUsedMib: null, tempC: null, powerW: null };
  let sampling: Promise<void> | undefined;
  function sample() {
    if (!deps.sampleGpu) return;
    sampling ??= deps.sampleGpu().then((devices) => {
      for (const field of ["memUsedMib", "powerW", "tempC"] as const) {
        const values = devices.map((device) => device[field]).filter((value) => value !== null);
        if (!values.length) continue;
        const current = field === "tempC" ? Math.max(...values) : values.reduce((sum, value) => sum + value, 0);
        gpuPeaks[field] = Math.max(gpuPeaks[field] ?? -Infinity, current);
      }
    }).catch(() => undefined).finally(() => { sampling = undefined; });
    return sampling;
  }

  await sample();
  const interval = deps.sampleGpu ? setInterval(sample, 1000) : undefined;
  const timeout = setTimeout(() => controller.abort(new HttpProbeTimeoutError("HTTP 压测超时")), timeoutMs);
  const samples: RequestMetrics[] = [];
  let elapsedMs = 0;
  try {
    for (let run = 0; run < runs; run++) {
      const started = now();
      const results = await Promise.allSettled(Array.from({ length: concurrency }, () => request()));
      controller.signal.throwIfAborted();
      elapsedMs += now() - started;
      for (const result of results) {
        if (result.status === "rejected") throw result.reason;
        samples.push(result.value);
      }
    }
  } finally {
    clearInterval(interval);
    clearTimeout(timeout);
    await sample();
  }

  return {
    params, samples, gpuPeaks,
    aggregateTokensPerSec: rate(samples.reduce((sum, item) => sum + item.generatedTokens, 0), elapsedMs),
    promptPerSec: summarize(samples.map((item) => item.promptPerSec)),
    genPerSec: summarize(samples.map((item) => item.genPerSec)),
    ttftMs: summarize(samples.map((item) => item.ttftMs)),
  };
}
