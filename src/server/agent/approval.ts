import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type {
  AgentJobPayload, ShellApprovalView, ShellAuthorization, ShellDecision, ShellJobResult, ShellLeaseView,
} from "@/core/shell-contract";
import {
  classifyShellCommand, hashShellSteps, matchesShellLease, resolveShellArgv, SHELL_TIERS, type ShellStep, type ShellTarget,
} from "@/core/shell-policy";
import { recordEvent } from "@/server/events";
import type { AgentHub } from "./hub";

const APPROVAL_TTL_MS = 180_000;
const CONTAINER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

export type ShellActor = { tokenId: number | null; label: string };
export interface ShellRequest {
  target: ShellTarget;
  container?: string;
  agentId?: string;
  steps: readonly ShellStep[];
  reason: string;
  timeoutSec?: number;
  waitSec?: number;
  kind?: ShellApprovalView["kind"];
}

export class ShellApprovalError extends Error {
  constructor(readonly code: string, readonly httpStatus: number, readonly details: object = {}) {
    super(code);
  }
}

type StoredPlan = Pick<ShellApprovalView, "container" | "steps"> & { timeoutSec: number };
type ApprovalRow = Omit<ShellApprovalView, "container" | "steps" | "approvedIndices" | "result"> & {
  stepsJson: string;
  stepsHash: string;
  approvedIndicesJson: string | null;
  resultJson: string | null;
};

export type ShellApprovalGateway = ReturnType<typeof createShellApprovalGateway>;

export function createShellApprovalGateway(
  db: Database.Database,
  hub: AgentHub,
  { now = Date.now, ensureNotifications = () => {} }: { now?: () => number; ensureNotifications?: () => void } = {},
) {
  const waiters = new Map<string, () => void>();
  const running = new Map<string, Promise<void>>();
  const columns = `id, agent_id AS agentId, (SELECT name FROM host_agents WHERE id = shell_approvals.agent_id) AS agentName,
    token_id AS tokenId, actor_label AS actorLabel, kind, target,
    steps_json AS stepsJson, steps_hash AS stepsHash, highest_tier AS highestTier, reason, status,
    approved_indices_json AS approvedIndicesJson, decision_note AS decisionNote, expires_at AS expiresAt,
    decided_at AS decidedAt, result_json AS resultJson, created_at AS createdAt`;
  const byId = db.prepare(`SELECT ${columns} FROM shell_approvals WHERE id = ?`);
  const expire = db.prepare(`UPDATE shell_approvals SET status = 'expired', decided_at = ?
    WHERE status = 'pending' AND expires_at <= ?`);
  const activeLeases = db.prepare(`SELECT id, agent_id AS agentId, token_id AS tokenId, scope_type AS scopeType,
    pattern, max_tier AS maxTier, expires_at AS expiresAt, revoked_at AS revokedAt, created_at AS createdAt
    FROM shell_leases WHERE revoked_at IS NULL AND expires_at > @now
    AND (@allActors = 1 OR token_id IS @tokenId) ORDER BY expires_at, id`);

  // The dispatch claim survives a restart. Treat the lost result as failed and never replay it.
  db.prepare(`UPDATE shell_approvals SET result_json = ? WHERE result_json IS NULL
    AND status IN ('approved','auto_full_access','auto_readonly','auto_lease')`).run(JSON.stringify({
    status: "failed", error: "panel_restarted", steps: [], output: [], truncated: false,
  } satisfies ShellJobResult));

  function listLeases(tokenId?: number | null): ShellLeaseView[] {
    return activeLeases.all({ now: now(), tokenId: tokenId ?? null, allActors: tokenId === undefined ? 1 : 0 }) as ShellLeaseView[];
  }

  function view(row: ApprovalRow): ShellApprovalView {
    const { stepsJson, stepsHash: _stepsHash, approvedIndicesJson, resultJson, ...fields } = row;
    const { container, steps } = JSON.parse(stepsJson) as StoredPlan;
    return {
      ...fields, container, steps,
      approvedIndices: approvedIndicesJson === null ? null : JSON.parse(approvedIndicesJson),
      result: resultJson === null ? null : JSON.parse(resultJson),
    };
  }

  function getRow(id: string): ApprovalRow {
    const timestamp = now();
    expire.run(timestamp, timestamp);
    const row = byId.get(id) as ApprovalRow | undefined;
    if (!row) throw new ShellApprovalError("approval_not_found", 404);
    return row;
  }

  function audit(kind: string, approval: Pick<ShellApprovalView, "id" | "agentId" | "actorLabel" | "highestTier">, status: string): void {
    recordEvent(db, kind, JSON.stringify({
      approvalId: approval.id, agentId: approval.agentId, actor: approval.actorLabel, tier: approval.highestTier, status,
    }));
  }

  function requireOnline(agentId: string, target: ShellTarget) {
    const hello = hub.online(agentId);
    if (!hello) throw new ShellApprovalError("agent_offline", 409);
    if (target === "container" && !hello.capabilities.includes("container")) throw new ShellApprovalError("container_unavailable", 409);
    return hello;
  }

  function jobSteps(target: ShellTarget, steps: StoredPlan["steps"], selected: number[]): AgentJobPayload["steps"] {
    return selected.map((stepIndex) => {
      const command = steps[stepIndex].command.trim();
      const argv = resolveShellArgv(target, command);
      return argv ? { stepIndex, argv } : { stepIndex, command };
    });
  }

  function dispatch(approval: ShellApprovalView, steps: AgentJobPayload["steps"], timeoutSec: number, authorization: ShellAuthorization) {
    const { id, target, container, agentId } = approval;
    audit("shell.execution_dispatched", approval, authorization);
    const task = hub.dispatchJob(agentId, { target, container, steps, timeoutSec, approvalId: id, authorization })
      .then((result) => {
        db.prepare("UPDATE shell_approvals SET result_json = ? WHERE id = ?").run(JSON.stringify(result), id);
        audit("shell.execution_finished", approval, result.status);
      }).finally(() => running.delete(id));
    running.set(id, task);
    void task.catch((error) => console.error("Shell job result could not be recorded", error));
    return task;
  }

  function poll(id: string, actor: ShellActor) {
    const row = getRow(id);
    if (actor.tokenId !== null && row.tokenId !== actor.tokenId) throw new ShellApprovalError("approval_not_found", 404);
    const record = view(row);
    const { agentId, target, container, highestTier, expiresAt, reason } = record;
    const approvalId = id;
    if (row.status === "pending") return {
      status: "pending_approval" as const, approvalId, expiresAt,
      summary: { agentId, target, container, highestTier, stepCount: record.steps.length, reason },
    };
    if (row.status === "rejected" || row.status === "expired") return { status: row.status, approvalId, note: record.decisionNote };
    if (record.result) return { ...record.result, approvalId, authorization: row.status };
    if (running.has(id)) return { status: "running" as const, approvalId };
    return { status: "failed" as const, approvalId, error: "result_unavailable" };
  }

  return {
    async submit(input: ShellRequest, actor: ShellActor, signal?: AbortSignal) {
      const { target, container, reason, timeoutSec = 60, waitSec = 45, kind = "batch" } = input;
      const steps = input.steps.map((step) => ({ ...step, tier: classifyShellCommand(step.command) }));
      const highestTier = SHELL_TIERS[Math.max(...steps.map(({ tier }) => SHELL_TIERS.indexOf(tier)))];
      if (highestTier === "hard_deny") {
        recordEvent(db, "shell.hard_denied", JSON.stringify({ actor: actor.label, target, tier: highestTier }));
        throw new ShellApprovalError("hard_deny", 403);
      }
      if (target === "container" ? !container || !CONTAINER_NAME.test(container) : container !== undefined) {
        throw new ShellApprovalError("invalid_container", 400);
      }
      const online = input.agentId === undefined ? hub.list().filter((agent) => agent.status === "online") : [];
      if (online.length > 1) throw new ShellApprovalError("agent_required", 400);
      const agentId = input.agentId ?? online[0]?.id;
      if (!agentId) throw new ShellApprovalError("agent_offline", 409);
      const { mode } = requireOnline(agentId, target);
      const indices = steps.map((_, idx) => idx);
      const argv = jobSteps(target, steps, indices);
      const createdAt = now();
      const tokenId = actor.tokenId;
      const leases = mode === "approval" ? listLeases(tokenId) : [];
      let status: ShellAuthorization | "pending" = "pending";
      if (mode === "full_access") status = "auto_full_access";
      else if (highestTier === "tier0_readonly" && process.env.PANEL_STRICT_TIER0_APPROVAL !== "true") status = "auto_readonly";
      else if (steps.every(({ command, tier }) => leases.some((lease) => matchesShellLease(lease, { agentId, tokenId, command, tier, now: createdAt })))) {
        status = "auto_lease";
      }

      const record: ShellApprovalView = {
        id: randomUUID(), agentId, tokenId, actorLabel: actor.label, kind, target, container, steps, highestTier, reason, status,
        approvedIndices: status === "pending" ? null : indices, decisionNote: null,
        expiresAt: createdAt + APPROVAL_TTL_MS, decidedAt: status === "pending" ? null : createdAt, result: null, createdAt,
      };
      if (status === "pending") ensureNotifications();
      db.transaction(() => {
        if (status === "pending") {
          expire.run(createdAt, createdAt);
          const existing = db.prepare("SELECT id FROM shell_approvals WHERE token_id IS ? AND status = 'pending' LIMIT 1").get(tokenId) as { id: string } | undefined;
          if (existing) throw new ShellApprovalError("pending_limit", 409, {
            approvalId: existing.id, message: "An approval is already pending for this actor. Poll it before submitting another batch.",
          });
        }
        db.prepare(`INSERT INTO shell_approvals(id, agent_id, token_id, actor_label, kind, target, steps_json, steps_hash,
          highest_tier, reason, status, approved_indices_json, expires_at, decided_at, created_at)
          VALUES (@id,@agentId,@tokenId,@actorLabel,@kind,@target,@stepsJson,@stepsHash,@highestTier,@reason,
          @status,@approvedIndicesJson,@expiresAt,@decidedAt,@createdAt)`).run({
          ...record, stepsJson: JSON.stringify({ container, steps, timeoutSec } satisfies StoredPlan),
          stepsHash: hashShellSteps(target, container, steps), approvedIndicesJson: record.approvedIndices && JSON.stringify(record.approvedIndices),
        });
        if (status === "pending") audit("shell.approval_requested", record, status);
      }).immediate();

      if (status !== "pending") await dispatch(record, argv, timeoutSec, status);
      else if (waitSec > 0 && !signal?.aborted) {
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", done);
            waiters.delete(record.id);
            resolve();
          };
          const timer = setTimeout(done, Math.min(waitSec, 60) * 1_000).unref();
          waiters.set(record.id, done);
          signal?.addEventListener("abort", done, { once: true });
        });
        if (!signal?.aborted) await running.get(record.id);
      }
      return poll(record.id, actor);
    },
    poll,
    decideApproval(id: string, decision: ShellDecision): ShellApprovalView {
      const timestamp = now();
      const row = getRow(id);
      if (row.status === "expired") throw new ShellApprovalError("approval_expired", 409);
      if (row.status !== "pending") throw new ShellApprovalError("approval_already_decided", 409);
      const record = view(row);
      const status = decision.action === "reject" ? "rejected" : "approved";
      let indices: number[] | null = null;
      let argv: AgentJobPayload["steps"] = [];
      const { timeoutSec } = JSON.parse(row.stepsJson) as StoredPlan;
      if (decision.action !== "reject") {
        requireOnline(row.agentId, row.target);
        if (hashShellSteps(row.target, record.container, record.steps) !== row.stepsHash) throw new ShellApprovalError("approval_changed", 409);
        if (row.tokenId !== null && !db.prepare("SELECT 1 FROM api_tokens WHERE id = ? AND (expires_at IS NULL OR expires_at > ?)").get(row.tokenId, timestamp)) {
          throw new ShellApprovalError("token_inactive", 409);
        }
        indices = decision.approvedIndices === undefined
          ? record.steps.map((_, index) => index) : [...new Set(decision.approvedIndices)].sort((a, b) => a - b);
        if (indices.length === 0 || indices.some((index) => !Number.isInteger(index) || index < 0 || index >= record.steps.length)) {
          throw new ShellApprovalError("invalid_selection", 400);
        }
        argv = jobSteps(row.target, record.steps, indices);
      }
      const note = decision.action === "reject" ? decision.note ?? null : null;
      db.transaction(() => {
        const claimed = db.prepare(`UPDATE shell_approvals SET status = ?, decided_at = ?, decision_note = ?, approved_indices_json = ?
          WHERE id = ? AND status = 'pending' AND expires_at > ?`).run(status, timestamp, note, indices && JSON.stringify(indices), id, timestamp);
        if (!claimed.changes) throw new ShellApprovalError("approval_already_decided", 409);
        if (decision.action === "approve_with_lease") {
          const insert = db.prepare(`INSERT INTO shell_leases(agent_id, token_id, scope_type, pattern, max_tier, expires_at, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)`);
          const expiresAt = timestamp + decision.leaseMinutes * 60_000;
          const patterns = new Map<string, ShellApprovalView["highestTier"]>();
          if (decision.leaseScope === "tier1_window") patterns.set("", "tier1_reversible");
          else {
            for (const step of argv) {
              const raw = record.steps[step.stepIndex].command.trim();
              const tier = classifyShellCommand(raw);
              if (tier === "tier2_high_risk" || tier === "hard_deny") continue;
              const words = step.argv ?? raw.split(/\s+/);
              const prefix = words[0] === "nvidia-smi" && words.includes("-pl") ? words.slice(0, -1).join(" ") : words.join(" ");
              patterns.set(prefix, tier);
            }
          }
          for (const [pattern, tier] of patterns) insert.run(row.agentId, row.tokenId, decision.leaseScope, pattern, tier, expiresAt, timestamp);
        }
        audit("shell.approval_decided", record, status);
      }).immediate();
      if (status === "approved") dispatch(record, argv, timeoutSec, "approved");
      waiters.get(id)?.();
      return { ...record, status, decidedAt: timestamp, decisionNote: note, approvedIndices: indices };
    },
    listApprovals({ tokenId, pendingOnly = false, limit = 30 }: { tokenId?: number | null; pendingOnly?: boolean; limit?: number } = {}): ShellApprovalView[] {
      const timestamp = now();
      expire.run(timestamp, timestamp);
      return (db.prepare(`SELECT ${columns} FROM shell_approvals WHERE (@allActors = 1 OR token_id IS @tokenId)
        AND (@pendingOnly = 0 OR status = 'pending') ORDER BY created_at DESC, id DESC LIMIT @limit`)
        .all({ allActors: tokenId === undefined ? 1 : 0, tokenId: tokenId ?? null, pendingOnly: pendingOnly ? 1 : 0, limit }) as ApprovalRow[]).map(view);
    },
    listLeases,
    revokeLease(id: number): boolean {
      const timestamp = now();
      const { changes } = db.prepare("UPDATE shell_leases SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL AND expires_at > ?")
        .run(timestamp, id, timestamp);
      if (changes) recordEvent(db, "shell.lease_revoked", JSON.stringify({ leaseId: id }));
      return changes > 0;
    },
  };
}
