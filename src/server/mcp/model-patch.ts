import { isDeepStrictEqual } from "node:util";
import { mergeConfigPatch } from "@/core/config-patch";
import { overridesSchema, type Overrides } from "@/core/schemas";
import { assertContainerConfigWrite } from "@/server/containerGuard";
import { recordEvent } from "@/server/events";
import { createModelRepo } from "@/server/repo/models";
import { createTuningRepo } from "@/server/repo/tuning";
import { maybeAutoSnapshot } from "@/server/snapshot";
import { maskTokens, type McpContext } from "./context";
import { assertLlamaConfigWrite } from "./llama-guard";

export function patchModelOverrides(
  scopes: McpContext["principal"]["scopes"],
  current: Overrides,
  serverPatch?: Record<string, unknown>,
  dockerPatch?: Record<string, unknown>,
): Overrides {
  const { docker, server } = overridesSchema.shape;
  const updated = overridesSchema.parse({
    ...current,
    ...(serverPatch === undefined ? {} : { server: mergeConfigPatch(current.server, serverPatch, server.unwrap().shape, "extra") }),
    ...(dockerPatch === undefined ? {} : { docker: mergeConfigPatch(current.docker, dockerPatch, docker.unwrap().shape) }),
  });
  if (updated.server === undefined) delete updated.server;
  if (updated.docker === undefined) delete updated.docker;
  assertContainerConfigWrite(scopes, current.docker, updated.docker);
  assertLlamaConfigWrite(scopes, current.server, updated.server);
  return updated;
}

export function saveModelPatch(
  { db, principal, actor }: McpContext,
  name: string,
  reason: string,
  serverPatch?: Record<string, unknown>,
  dockerPatch?: Record<string, unknown>,
) {
  const models = createModelRepo(db);
  const result = db.transaction(() => {
    const previous = models.getModel(name);
    if (!previous) throw new Error(`模型不存在: ${name}`);
    const overrides = patchModelOverrides(principal.scopes, previous.overrides, serverPatch, dockerPatch);
    if (isDeepStrictEqual(overrides, previous.overrides)) {
      return { name, changed: false, revisionId: null, overrides, updatedAt: previous.updated_at };
    }
    const revision = createTuningRepo(db).recordRevision(name, previous.overrides, { actor, reason: maskTokens(reason) });
    const updated = models.updateModel(name, { overrides });
    recordEvent(db, "model.update", `更新模型 ${name} 的配置，变更前快照 #${revision.id}`);
    return { name, changed: true, revisionId: revision.id, overrides: updated.overrides, updatedAt: updated.updated_at };
  }).immediate();
  if (result.changed) maybeAutoSnapshot(db);
  return result;
}
