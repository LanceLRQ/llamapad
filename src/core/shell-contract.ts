import type { ShellLeaseMatch, ShellLeaseScope, ShellRiskTier, ShellStep, ShellTarget } from "./shell-policy";

export const AGENT_MODES = ["approval", "full_access"] as const;
export type AgentMode = (typeof AGENT_MODES)[number];
export const MAX_SHELL_STEPS = 20;
export const MAX_SHELL_OUTPUT_BYTES = 64 * 1024;
export const MAX_SHELL_TIMEOUT_SEC = 300;

export interface HostAgentView {
  id: string;
  name: string;
  mode: AgentMode;
  hostname: string | null;
  osInfo: string | null;
  version: string | null;
  capabilities: string[];
  policySummary: Record<string, unknown> | null;
  status: "online" | "offline";
  lastSeenAt: number | null;
  createdAt: number;
}

export type ShellAuthorization = "approved" | "auto_full_access" | "auto_readonly" | "auto_lease";
export type ShellApprovalStatus = ShellAuthorization | "pending" | "rejected" | "expired";
export const SHELL_RESULT_STATUSES = ["completed", "failed", "canceled", "timed_out"] as const;

export interface AgentJobCompletion {
  status: (typeof SHELL_RESULT_STATUSES)[number];
  steps: { stepIndex: number; exitCode: number | null; durationMs: number; truncated: boolean }[];
  truncated: boolean;
  error?: string;
}

export interface ShellJobResult extends AgentJobCompletion {
  output: { stepIndex: number; stdout: string; stderr: string }[];
}

export interface AgentJobPayload {
  target: ShellTarget;
  container?: string;
  steps: { stepIndex: number; argv?: string[]; command?: string }[];
  timeoutSec: number;
  maxOutputBytes?: number;
  approvalId: string;
  authorization: ShellAuthorization;
}

export interface ShellApprovalView {
  id: string;
  agentId: string;
  agentName?: string;
  tokenId: number | null;
  actorLabel: string;
  kind: "preset" | "batch";
  target: ShellTarget;
  container?: string;
  steps: (ShellStep & { tier: ShellRiskTier })[];
  highestTier: ShellRiskTier;
  reason: string;
  status: ShellApprovalStatus;
  approvedIndices: number[] | null;
  decisionNote: string | null;
  expiresAt: number;
  decidedAt: number | null;
  result: ShellJobResult | null;
  createdAt: number;
}

export interface ShellLeaseView extends ShellLeaseMatch {
  id: number;
  createdAt: number;
}

export type ShellDecision =
  | { action: "approve_once"; approvedIndices?: number[] }
  | { action: "approve_with_lease"; leaseScope: ShellLeaseScope; leaseMinutes: 15 | 30 | 60; approvedIndices?: number[] }
  | { action: "reject"; note?: string };
