import { isDeepStrictEqual } from "node:util";
import type Database from "better-sqlite3";
import { z } from "zod";
import { mergeConfig } from "@/core/config";
import { deviceIndexMap, visibleDevices } from "@/lib/gpu-visibility";
import { HttpProbeTimeoutError, httpProbeParamsSchema, ModelBenchmarkBusyError, runHttpProbe } from "@/server/benchmark/httpProbe";
import { llamaBenchParamsSchema, runLlamaBench } from "@/server/benchmark/llamaBench";
import { resolveModelFiles } from "@/server/fsScanner";
import {
  getHardwareProbe, getModelBenchmarkLock, getPanelModelsRoot, getRuntimeService, getSharedDockerAdapter,
} from "@/server/locators";
import { getModelsHost } from "@/server/panelConfig";
import { createModelRepo } from "@/server/repo/models";
import { createTuningRepo } from "@/server/repo/tuning";

export const benchmarkBodySchema = z.discriminatedUnion("mode", [
  httpProbeParamsSchema.extend({ mode: z.literal("http_probe") }),
  llamaBenchParamsSchema.safeExtend({ mode: z.literal("llama_bench") }),
]);

export async function benchmarkModel(
  db: Database.Database,
  name: string,
  input: z.output<typeof benchmarkBodySchema>,
  note?: string,
): Promise<{ status: number; data: Record<string, unknown> & { error?: string } }> {
  try {
    return await getModelBenchmarkLock().run(name, async () => {
      const models = createModelRepo(db);
      const model = models.getModel(name);
      if (!model) return { status: 404, data: { error: `模型不存在: ${name}` } };
      const { docker, server } = mergeConfig(models.getDefaultConfig(), model.overrides);
      const hardware = getHardwareProbe();
      const tuning = createTuningRepo(db);
      const revision = tuning.listRevisions(name, 1)[0];
      let revisionBeforeId = revision && isDeepStrictEqual(revision.overrides, model.overrides) ? revision.id : undefined;
      let paramsDiff: unknown;
      let run: () => ReturnType<typeof runHttpProbe> | ReturnType<typeof runLlamaBench>;

      if (input.mode === "http_probe") {
        const { mode, ...params } = input;
        const runtime = await getRuntimeService().getRuntimeStatus();
        const target = runtime.models.find((entry) => entry.model === name);
        if (!target || target.hostPort === null) {
          return { status: 409, data: { error: "模型未运行或缺少实际端口" } };
        }
        const { hostPort } = target;
        const configStale = target.startedAt !== null && Date.parse(model.updated_at) > Date.parse(target.startedAt);
        if (configStale) revisionBeforeId = undefined;
        const runningGpu = (await getSharedDockerAdapter().status(target.container))?.gpu;
        paramsDiff = { mode, ...params, configStale };
        run = () => runHttpProbe({ model: name, hostPort }, params, {
          sampleGpu: runningGpu ? async () => visibleDevices(await hardware.sampleGpus(), runningGpu) : undefined,
        });
      } else {
        const { mode, ...params } = input;
        const modelFile = resolveModelFiles(getPanelModelsRoot(), model.gguf_file).files[0]?.rel;
        if (!modelFile) return { status: 422, data: { error: `模型文件缺失: ${model.gguf_file}` } };
        const modelsHostPath = getModelsHost();
        if (!modelsHostPath) return { status: 422, data: { error: "models 宿主机路径未解析" } };
        const benchParams = {
          ngl: docker.gpu === "none" ? 0 : server.gpu_layers,
          fa: server.flash_attention, b: server.batch_size, ub: server.ubatch_size,
          ctk: server.cache_type_k, ctv: server.cache_type_v, sm: server.split_mode,
          ts: server.tensor_split?.split(",").map(Number),
          ...params,
        };
        // 单卡模式沿用模型主卡，容器内编号自然为 llama-bench 的默认 0。
        const mainGpu = server.main_gpu;
        const gpu = benchParams.sm === "none" && mainGpu !== undefined &&
          (docker.gpu === "all" || deviceIndexMap(docker.gpu)?.includes(mainGpu)) ? `device=${mainGpu}` : docker.gpu;
        paramsDiff = { mode, ...benchParams };
        run = () => runLlamaBench(getSharedDockerAdapter(), {
          image: docker.image, gpu, modelsHostPath, modelFile,
        }, benchParams);
      }

      const { fingerprint } = await hardware.getProfile();
      let status = 200;
      let failure: string | undefined;
      let metrics: unknown;
      try {
        const measured = await run();
        if ("timedOut" in measured) {
          if (measured.timedOut) {
            status = 504;
            failure = "llama-bench 超时";
          } else if (measured.exitCode !== 0) {
            status = 502;
            failure = `llama-bench 退出码 ${measured.exitCode}`;
          }
        }
        metrics = measured;
      } catch (error) {
        status = error instanceof HttpProbeTimeoutError ? 504 : 502;
        failure = error instanceof Error ? error.message : String(error);
        metrics = { error: failure };
      }

      const experiment = tuning.recordExperiment({
        model: name, mode: input.mode, revisionBeforeId, hardwareFingerprint: fingerprint, paramsDiff, metrics,
        verdict: status === 200 ? "recorded" : status === 504 ? "timeout" : "failed",
        note: note === undefined ? failure : [failure, note].filter(Boolean).join("\n"),
      });
      return { status, data: { experiment, metrics, ...(failure ? { error: failure } : {}) } };
    });
  } catch (error) {
    if (error instanceof ModelBenchmarkBusyError) return { status: 409, data: { error: error.message } };
    return { status: 500, data: { error: error instanceof Error ? error.message : String(error) } };
  }
}
