import type Database from "better-sqlite3";
import type { ServerConfig } from "@/core/schemas";
import type { RequireAuthResult } from "@/server/auth";
import { assertContainerConfigWrite, ContainerConfigWriteError } from "@/server/containerGuard";
import { getRuntimeService } from "@/server/locators";
import { createModelRepo } from "@/server/repo/models";
import { createTuningRepo } from "@/server/repo/tuning";
import { ReasoningEffortNotAllowedError, RuntimeBusyError } from "@/server/runtime";
import { maybeAutoSnapshot } from "@/server/snapshot";

export async function rollbackModel(
  db: Database.Database,
  name: string,
  principal: Exclude<RequireAuthResult, Response>,
  { revisionId, restart, drain }: { revisionId?: number; restart?: boolean; drain?: boolean },
  checkServer?: (before: Partial<ServerConfig> | undefined, after: Partial<ServerConfig> | undefined) => void,
): Promise<{ status: number; data: Record<string, unknown> & { error?: string } }> {
  const models = createModelRepo(db);
  const tuning = createTuningRepo(db);

  try {
    const result = db.transaction(() => {
      const previous = models.getModel(name);
      if (!previous) return { status: 404, data: { error: `模型不存在: ${name}` } } as const;
      const revision = revisionId === undefined ? tuning.listRevisions(name, 1)[0] : tuning.getRevision(revisionId);
      if (!revision || revision.model !== name) {
        return { status: 404, data: { error: "配置快照不存在" } } as const;
      }
      assertContainerConfigWrite(principal.scopes, previous.overrides.docker, revision.overrides.docker);
      checkServer?.(previous.overrides.server, revision.overrides.server);
      const backupRevision = tuning.recordRevision(name, previous.overrides, {
        reason: "model.rollback", actor: principal.kind === "session" ? "session" : `token:${principal.tokenId}`,
      });
      const model = models.updateModel(name, { overrides: revision.overrides });
      db.prepare("INSERT INTO events(ts, kind, message) VALUES (?, ?, ?)").run(
        Date.now(), "model.rollback", `模型 ${name} 恢复配置快照 #${revision.id}`,
      );
      return { status: 200, data: { model, revision, backupRevision } } as const;
    }).immediate();
    if (result.status !== 200) return result;

    maybeAutoSnapshot(db);
    if (!restart) return result;
    try {
      const restarted = await getRuntimeService().restartModel(name, { drain });
      return { status: 200, data: { ...result.data, restart: restarted } };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = error instanceof RuntimeBusyError ? 409
        : error instanceof ReasoningEffortNotAllowedError || message.includes("模型文件缺失") ? 422 : 500;
      return { status, data: { ...result.data, restored: true, error: message } };
    }
  } catch (error) {
    if (error instanceof ContainerConfigWriteError) throw error;
    return { status: 400, data: { error: error instanceof Error ? error.message : String(error) } };
  }
}
