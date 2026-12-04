import { z } from "zod";
import { AGENT_MODES, MAX_SHELL_STEPS, SHELL_RESULT_STATUSES } from "@/core/shell-contract";
import { panelRequestOrigin } from "@/lib/panel-origin";
import { requireAuth } from "@/server/auth";
import { getDb } from "@/server/db";

const gpuIndex = z.string().regex(/^(0|[1-9][0-9]{0,3})$/);
const nonNegative = z.number().int().nonnegative();
const nullableInt = nonNegative.nullable().optional();
const stepIndex = nonNegative.max(MAX_SHELL_STEPS - 1);
const overlaySchema = z.strictObject({
  gpuNuma: z.record(gpuIndex, nonNegative.nullable()).optional(),
  gpuPcie: z.record(gpuIndex, z.strictObject({ pcieGen: nullableInt, pcieMaxGen: nullableInt, pcieWidth: nullableInt, pcieMaxWidth: nullableInt })).optional(),
  numaNodes: z.array(z.strictObject({ id: nonNegative, cpus: z.array(nonNegative).max(8_192), memoryBytes: nonNegative.optional() })).max(256).optional(),
  blockDevices: z.array(z.strictObject({
    name: z.string().max(128), sizeBytes: nonNegative, mountpoints: z.array(z.string().max(4_096)).max(128).optional(),
    fsType: z.string().max(128).optional(), rotational: z.boolean().optional(),
  })).max(256).optional(),
});

export const helloSchema = z.strictObject({
  connectionId: z.uuid(), hostname: z.string().max(255), osInfo: z.string().max(255), version: z.string().max(128),
  mode: z.enum(AGENT_MODES), capabilities: z.array(z.string().max(80)).max(32),
  policySummary: z.record(z.string().max(80), z.unknown()), hardwareOverlay: overlaySchema.nullish(),
});

export const outputSchema = z.strictObject({
  stepIndex, stream: z.enum(["stdout", "stderr"]), chunk: z.string().max(8_192),
});

export const completionSchema = z.strictObject({
  status: z.enum(SHELL_RESULT_STATUSES),
  steps: z.array(z.strictObject({ stepIndex, exitCode: z.number().int().nullable(), durationMs: nonNegative, truncated: z.boolean() })).max(MAX_SHELL_STEPS),
  truncated: z.boolean(), error: z.string().max(1_024).optional(),
});

const approvedIndices = z.array(stepIndex).min(1).max(MAX_SHELL_STEPS).optional();
export const decisionSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("approve_once"), approvedIndices }),
  z.strictObject({ action: z.literal("approve_with_lease"), leaseScope: z.enum(["command_prefix", "tier1_window"]), leaseMinutes: z.literal([15, 30, 60]), approvedIndices }),
  z.strictObject({ action: z.literal("reject"), note: z.string().trim().max(500).optional() }),
]);

export function agentError(error: string, status: number, details?: object): Response {
  return Response.json({ error, ...details }, { status, headers: { "Cache-Control": "no-store" } });
}

export async function requireAgentAdmin(req: Request) {
  const auth = await requireAuth(req, getDb(), { allowBearer: false });
  if (auth instanceof Response) return auth;
  const origin = req.headers.get("origin");
  const publicOrigin = panelRequestOrigin(req);
  if (!publicOrigin || (origin !== null && origin !== publicOrigin)) return agentError("invalid_origin", 403);
  return { ...auth, publicOrigin };
}

/** Bound the body before decoding. This also covers chunked requests without Content-Length. */
export async function readAgentJson(req: Request): Promise<unknown> {
  if (!req.body) return {};
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 256 * 1024) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}
