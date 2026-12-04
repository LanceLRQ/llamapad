import { describe, expect, it, vi } from "vitest";
import { createModelBenchmarkLock, HttpProbeTimeoutError, runHttpProbe } from "./httpProbe";

describe("HTTP 压测", () => {
  it("并发运行固定 prompt，按原生 timings 统计，并采样 GPU", async () => {
    let pending = 0;
    let maxPending = 0;
    let time = 0;
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => {
      maxPending = Math.max(maxPending, ++pending);
      await Promise.resolve();
      pending--;
      time += 250;
      return Response.json({
        timings: { prompt_n: 64, predicted_n: 16, prompt_per_second: 128, predicted_per_second: 32, prompt_ms: 500, predicted_ms: 500 },
      });
    });
    const sampleGpu = vi.fn()
      .mockResolvedValueOnce([{ memUsedMib: 900, tempC: 60, powerW: 120 }])
      .mockResolvedValueOnce([{ memUsedMib: 1200, tempC: 65, powerW: 110 }]);
    const result = await runHttpProbe(
      { model: "sample", hostPort: 23567 }, { promptTokens: 64, genTokens: 16, concurrency: 2, runs: 2 },
      { fetch: fetchImpl, now: () => time, sampleGpu },
    );
    expect(maxPending).toBe(2);
    expect(fetchImpl.mock.calls).toHaveLength(4);
    const requests = fetchImpl.mock.calls.map(([url, options]) => {
      expect(url).toMatch(/:23567\/completion$/);
      return JSON.parse(String(options?.body));
    });
    expect(requests.every((body) => body.prompt === requests[0].prompt)).toBe(true);
    expect(requests[0]).toMatchObject({ cache_prompt: false, n_predict: 16, seed: 42, temperature: 0 });
    expect(result).toMatchObject({
      aggregateTokensPerSec: 64,
      promptPerSec: { avg: 128, p50: 128, p95: 128 },
      genPerSec: { avg: 32, p50: 32, p95: 32 },
      ttftMs: { avg: 531.25, p50: 531.25, p95: 531.25 },
      gpuPeaks: { memUsedMib: 1200, tempC: 65, powerW: 120 },
    });
  });

  it("降级到 chat SSE，首个输出 token 才结束 TTFT 计时", async () => {
    let time = 0;
    const encoder = new TextEncoder();
    const frames = [
      { choices: [{ delta: { role: "assistant" } }] },
      { choices: [{ delta: { reasoning_content: "first token" } }] },
      { choices: [], usage: { prompt_tokens: 64, completion_tokens: 16 } },
    ];
    const fetchImpl = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.endsWith("/completion")) return new Response(null, { status: 404 });
      let frame = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (frame === frames.length) {
            controller.close();
            return;
          }
          time += 50;
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(frames[frame++])}\n\n`));
        },
      }, { highWaterMark: 0 });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    });
    const result = await runHttpProbe(
      { model: "sample", hostPort: 23567 }, { promptTokens: 64, genTokens: 16, runs: 1 },
      { fetch: fetchImpl, now: () => time },
    );
    expect(fetchImpl.mock.calls[1]?.[0]).toMatch(/\/v1\/chat\/completions$/);
    expect(result).toMatchObject({
      promptPerSec: { avg: 640 }, genPerSec: { avg: 320 }, ttftMs: { avg: 100 },
      samples: [{ endpoint: "chat_completions", ttftSource: "stream", generatedTokens: 16 }],
    });
  });

  it("超时中止该轮请求并清理锁", async () => {
    const lock = createModelBenchmarkLock();
    const fetchImpl = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    }));
    const benchmark = lock.run("one", () => runHttpProbe(
      { model: "one", hostPort: 23567 }, { runs: 1, timeoutMs: 20 }, { fetch: fetchImpl },
    ));
    await expect(lock.run("one", async () => null)).rejects.toMatchObject({ name: "ModelBenchmarkBusyError" });
    await expect(lock.run("two", async () => 2)).resolves.toBe(2);
    await expect(benchmark).rejects.toBeInstanceOf(HttpProbeTimeoutError);
    await expect(lock.run("one", async () => 1)).resolves.toBe(1);
  });

  it("上游流提前结束时拒绝把不完整的生成计为成功", async () => {
    const fetchImpl = async () => new Response('data: {"content":"partial","stop":false}\n\n', {
      headers: { "content-type": "text/event-stream" },
    });
    await expect(runHttpProbe(
      { model: "sample", hostPort: 23567 }, { runs: 1 }, { fetch: fetchImpl },
    )).rejects.toThrow(/结束帧/);
  });
});
