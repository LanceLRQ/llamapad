import type Database from "better-sqlite3";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { withLoraAdapters } from "@/core/args";
import { mergeConfig } from "@/core/config";
import { shardInfo } from "@/core/files";
import type { DefaultConfig, ModelConfig } from "@/core/schemas";
import { estimateVramUsage } from "@/core/vram-estimate";
import { detectReasoningEffort } from "@/lib/reasoning-effort";
import { siblingShards } from "@/server/filesApi";
import { hasGlob, resolveModelFiles } from "@/server/fsScanner";
import { getGgufMeta } from "@/server/ggufMeta";
import { getPanelModelsRoot, getRunsRepo, getRuntimeService, getSharedDockerAdapter } from "@/server/locators";
import { getModelsHost } from "@/server/panelConfig";
import { getModelPreflight } from "@/server/preflight";
import { probeReady } from "@/server/readiness";
import { createModelRepo } from "@/server/repo/models";
import { createTuningRepo } from "@/server/repo/tuning";
import { buildContainerSpec } from "@/server/runtime";

function inspectFiles(root: string, configuredPath?: string) {
  const files = configuredPath === undefined ? [] : resolveModelFiles(root, configuredPath).files;
  const firstFile = files[0]?.rel ?? null;
  const expected = shardInfo(firstFile ?? configuredPath ?? "")?.total ?? files.length;
  // llama.cpp 会从首片发现同组文件，精确路径也需要统计其余分片。
  if (configuredPath && firstFile && !hasGlob(configuredPath) && expected > 1) {
    for (const sibling of siblingShards(root, firstFile)) {
      files.push(...resolveModelFiles(root, sibling).files);
    }
  }
  const status = configuredPath === undefined ? "not_configured" : files.length === 0 ? "missing"
    : files.length < expected ? "partial" : "resolved";
  return {
    configuredPath: configuredPath ?? null, status, firstFile, shardCount: files.length,
    expectedShardCount: expected, totalBytes: files.reduce((total, file) => total + file.size, 0),
  };
}

export async function readModelArtifacts(db: Database.Database, model: ModelConfig, writeCache = true) {
  const root = getPanelModelsRoot();
  const files = {
    gguf: inspectFiles(root, model.gguf_file),
    mmproj: inspectFiles(root, model.mmproj_file),
    draft: inspectFiles(root, model.draft_file),
  };
  const meta = files.gguf.firstFile ? await getGgufMeta(db, join(root, files.gguf.firstFile), { writeCache }) : null;
  return { files, meta };
}

export function buildModelPlan(
  model: ModelConfig, defaults: DefaultConfig, { files, meta }: Awaited<ReturnType<typeof readModelArtifacts>>,
) {
  const merged = mergeConfig(defaults, model.overrides);
  const useDraft = merged.server.spec_type !== "none";
  const spec = buildContainerSpec(model, defaults, getModelsHost(), {
    ggufRel: files.gguf.firstFile ?? model.gguf_file,
    mmprojRel: files.mmproj.firstFile ?? undefined,
    draftRel: useDraft ? files.draft.firstFile ?? undefined : undefined,
  });
  if (merged.docker.args_override === undefined) {
    merged.server = withLoraAdapters(merged.server, model.lora_adapters, merged.docker.model_mount ?? "/models");
  }

  const gpuEnabled = merged.docker.gpu !== "none";
  const vramEstimate = estimateVramUsage({
    fileSizeBytes: files.gguf.totalBytes,
    mmprojSizeBytes: gpuEnabled ? files.mmproj.totalBytes : undefined,
    draftSizeBytes: gpuEnabled && useDraft ? files.draft.totalBytes : undefined,
    ggufMeta: meta, server: merged.server, gpuLayers: gpuEnabled ? undefined : 0,
  });
  if (merged.docker.args_override !== undefined || merged.docker.extra_args?.length) {
    vramEstimate.confidence = "low";
    vramEstimate.notes.push("自定义 CLI 参数可能改变实际显存占用");
  }
  if (files.gguf.status === "partial") {
    vramEstimate.confidence = "low";
    vramEstimate.notes.push("主模型部分分片缺失");
  }
  if (gpuEnabled && (files.mmproj.status === "missing" || files.mmproj.status === "partial" ||
      (useDraft && (files.draft.status === "missing" || files.draft.status === "partial")))) {
    vramEstimate.confidence = "low";
    vramEstimate.notes.push("已启用的模型附件文件不完整");
  }

  return { merged, spec, vramEstimate };
}

export async function inspectModel(db: Database.Database, name: string) {
  const repo = createModelRepo(db);
  const model = repo.getModel(name);
  if (!model) return null;

  const defaults = repo.getDefaultConfig();
  const [{ files, meta }, status] = await Promise.all([
    readModelArtifacts(db, model),
    getRuntimeService().getRuntimeStatus(),
  ]);
  const { merged, spec, vramEstimate } = buildModelPlan(model, defaults, { files, meta });
  const running = status.models.find((entry) => entry.model === name);
  const hostPort = running?.hostPort ?? null;
  const [ready, live] = await Promise.all([
    hostPort !== null && probeReady(hostPort),
    running ? getSharedDockerAdapter().status(running.container) : null,
  ]);
  const configStale = running?.startedAt != null && Date.parse(model.updated_at) > Date.parse(running.startedAt);
  const liveArgs = live?.args;
  const matchedArgs = liveArgs && (isDeepStrictEqual(liveArgs, spec.args) || isDeepStrictEqual(liveArgs, spec.nativeReasoningArgs))
    ? liveArgs : undefined;

  const { chatTemplate = null, ...metadata } = meta ?? {};
  const tuning = createTuningRepo(db);
  return {
    model,
    effective: {
      ...merged, args: matchedArgs ?? spec.args,
      ...(matchedArgs === undefined && spec.nativeReasoningArgs ? { nativeReasoningArgs: spec.nativeReasoningArgs } : {}),
    },
    files,
    ggufMeta: meta && { ...metadata, reasoningEffortSupport: detectReasoningEffort(chatTemplate) },
    vramEstimate,
    preflight: getModelPreflight(name, merged.docker.gpu),
    runtime: { running: running !== undefined, hostPort, ready, configStale, args: liveArgs ?? null },
    recentRuns: getRunsRepo().listRuns(10, name),
    recentExperiments: tuning.listExperiments(name, 5),
    revisions: tuning.listRevisions(name, 10),
  };
}
