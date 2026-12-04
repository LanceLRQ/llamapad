import { z } from "zod";
import { modelSchema } from "@/core/schemas";
import type { McpContext } from "../context";
import { saveModelPatch } from "../model-patch";

export function registerAdminTools(ctx: McpContext): void {
  ctx.tool("model_patch_container", {
    scope: "container_admin",
    description: "Patch Docker overrides for a model under the container write and mount guards. Null clears an override.",
    inputSchema: { name: modelSchema.shape.name, dockerPatch: z.record(z.string(), z.unknown()) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    audit: ({ name }) => ({ target: name }),
  }, ({ name, dockerPatch }) => saveModelPatch(ctx, name, "model_patch_container", undefined, dockerPatch));
}
