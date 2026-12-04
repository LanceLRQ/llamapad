import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { sharedInodePaths } from "@/lib/unclaimed-view";
import { recordEvent } from "@/server/events";
import { moveFiles } from "@/server/fileMove";
import {
  bulkDeleteFiles,
  getFileRefs,
  getFilesTree,
  planFileMove,
  planFileRename,
  siblingShards,
} from "@/server/filesApi";
import { getDiskUsage, hasGlob, scanTree } from "@/server/fsScanner";
import { getPanelModelsRoot, getRuntimeService } from "@/server/locators";
import { runningModelNames } from "@/server/runtime";
import { maybeAutoSnapshot } from "@/server/snapshot";
import type { McpContext } from "../context";

function requiredPath(root: string, value: string | undefined, field: string): string {
  if (value === undefined) throw new Error(`${field} is required for this action`);
  if (isAbsolute(value) || hasGlob(value) || value.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`${field} must be a concrete path relative to the models root`);
  }
  const directory = field === "toFolder" ? value : dirname(value);
  const target = join(root, directory);
  if (existsSync(target) && realpathSync(target) !== join(realpathSync(root), directory)) {
    throw new Error(`${field} cannot use a symbolic link directory`);
  }
  return value;
}

export function registerFileTools({ db, principal, tool }: McpContext): void {
  const canWrite = principal.scopes.has("files_write");
  const readActions = ["tree", "refs", "disk"] as const;
  const writeActions = ["move", "rename", "delete"] as const;
  const scopeForAction = (action: string) => readActions.some((read) => read === action)
    ? "read" as const
    : "files_write" as const;

  tool("file_manage", {
    scope: ["read", "files_write"],
    description: canWrite
      ? "Inspect the model library or move, rename, and delete model files. Moves and renames update model references."
      : "Inspect the model file tree, file references, or disk usage.",
    inputSchema: {
      action: z.enum(canWrite ? [...readActions, ...writeActions] : readActions),
      path: z.string().min(1).optional().describe("Models-root-relative path for refs or deletion"),
      from: z.string().min(1).optional().describe("Models-root-relative source path for move or rename"),
      toFolder: z.string().min(1).optional().describe("Existing destination directory for move"),
      newName: z.string().min(1).optional().describe("New GGUF filename or shard-group prefix for rename"),
      paths: z.array(z.string().min(1)).min(1).max(200).optional().describe("Paths for bulk deletion"),
      force: z.boolean().optional().describe("Allow deletion of files referenced by stopped models"),
    },
    annotations: {
      readOnlyHint: !canWrite,
      destructiveHint: canWrite,
      idempotentHint: !canWrite,
      openWorldHint: false,
    },
    requiredScope: ({ action }) => scopeForAction(action),
    audit: ({ action, path, from }) => scopeForAction(action) === "read" ? false : { action, target: from ?? path },
  }, async ({ action, path, paths, from, toFolder, newName, force }) => {
    const root = getPanelModelsRoot();
    if (action === "tree") return { tree: getFilesTree(db, root) };
    if (action === "disk") return getDiskUsage(root);

    const running = runningModelNames(await getRuntimeService().getRuntimeStatus());
    if (action === "refs") {
      const rel = requiredPath(root, path, "path");
      const refs = getFileRefs(db, root, rel);
      return {
        refs,
        runningLocked: refs.some(({ modelName }) => running.has(modelName)),
        siblings: siblingShards(root, rel),
        sharedWith: sharedInodePaths(scanTree(root), rel),
      };
    }
    if (action === "delete") {
      if (path !== undefined && paths !== undefined) throw new Error("Pass either path or paths for deletion");
      const targets = (paths ?? [path]).map((entry) => requiredPath(root, entry, "path"));
      const result = await bulkDeleteFiles(db, root, targets, {
        runningModels: running,
        force: force ?? false,
      });
      if (result.deleted.length > 0) recordEvent(db, "file.delete", `批量删除 ${result.deleted.length} 个文件`);
      return result;
    }

    const source = requiredPath(root, from, "from");
    const plan = action === "move"
      ? planFileMove(db, root, running, { from: source, toFolder: requiredPath(root, toFolder, "toFolder") })
      : planFileRename(db, root, running, { from: source, newName: requiredPath(root, newName, "newName") });
    moveFiles({ db }, {
      from: plan.fromRels.map((rel) => join(root, rel)),
      to: plan.toRels.map((rel) => join(root, rel)),
      refUpdates: plan.refUpdates,
    });
    maybeAutoSnapshot(db);
    recordEvent(db, `file.${action}`, `${action === "move" ? "移动" : "重命名"} ${plan.fromRels.length} 个文件`);
    return { moved: plan.toRels, refUpdates: plan.refChanges };
  });
}
