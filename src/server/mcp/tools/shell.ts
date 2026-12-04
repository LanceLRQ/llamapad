import { z } from "zod";
import { MAX_SHELL_STEPS, MAX_SHELL_TIMEOUT_SEC } from "@/core/shell-contract";
import { SHELL_PRESETS } from "@/core/shell-policy";
import { ShellApprovalError, type ShellRequest } from "@/server/agent/approval";
import { getAgentHub, getShellApprovalGateway } from "@/server/locators";
import { McpToolError, readAnnotations, type McpContext } from "../context";

const agentIdSchema = z.string().min(1).max(128).optional();
const presetNames = Object.keys(SHELL_PRESETS) as (keyof typeof SHELL_PRESETS)[];

export function registerShellTools(ctx: McpContext): void {
  const actor = { label: ctx.actor, tokenId: ctx.principal.tokenId ?? null };

  async function submit(input: ShellRequest, signal: AbortSignal) {
    try {
      return await getShellApprovalGateway().submit(input, actor, signal);
    } catch (error) {
      if (error instanceof ShellApprovalError) throw new McpToolError(error.code, error.details);
      throw error;
    }
  }

  ctx.tool("shell_list_agents", {
    scope: "shell", inputSchema: {}, annotations: readAnnotations,
    description: "List live Host Agents, their local approval mode, and their reported capabilities.",
  }, () => ({ agents: getAgentHub().list().filter(({ status }) => status === "online") }));

  ctx.tool("shell_run_preset", {
    scope: "shell", inputSchema: { preset: z.enum(presetNames), agentId: agentIdSchema }, annotations: readAnnotations,
    description: "Run one fixed-argument, read-only hardware or managed-container inventory probe on a Host Agent. The panel may require Tier 0 approval.",
  }, ({ preset, agentId }, signal) => submit({
    agentId, target: "host", kind: "preset", reason: `Read-only probe: ${preset}`, steps: [{ command: SHELL_PRESETS[preset].join(" ") }],
  }, signal));

  ctx.tool("shell_exec_batch", {
    scope: "shell", description: "Submit a batch of host or managed-container shell commands to a Host Agent. Tier 0 read-only commands auto-run in approval mode; Tier 1/2 commands wait for user approval (or active lease for Tier 1) unless the Agent runs in full_access mode. Hard-denied destructive commands are always blocked. If the response is pending_approval, use shell_exec_poll.",
    inputSchema: {
      target: z.enum(["host", "container"]), container: z.string().min(1).max(128).optional(), agentId: agentIdSchema,
      steps: z.array(z.strictObject({ command: z.string().trim().min(1).max(2048), note: z.string().trim().max(500).optional() })).min(1).max(MAX_SHELL_STEPS),
      reason: z.string().trim().min(1).max(500), timeoutSec: z.number().int().min(1).max(MAX_SHELL_TIMEOUT_SEC).optional(),
      waitSec: z.number().int().min(0).max(60).optional(),
    },
    annotations: { ...readAnnotations, readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    audit: ({ agentId }) => ({ target: agentId }),
  }, submit);

  ctx.tool("shell_exec_poll", {
    scope: "shell", inputSchema: { approvalId: z.uuid() }, annotations: readAnnotations,
    description: "Read the status, rejection note, or execution result of an existing approval owned by this caller. Poll the same ID until it is resolved.",
  }, ({ approvalId }) => {
    try {
      return getShellApprovalGateway().poll(approvalId, actor);
    } catch (error) {
      if (error instanceof ShellApprovalError) throw new McpToolError(error.code, error.details);
      throw error;
    }
  });
}
