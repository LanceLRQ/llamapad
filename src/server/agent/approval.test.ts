import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentJobPayload } from "@/core/shell-contract";
import { issueApiToken } from "@/server/auth";
import { openDb, runMigrations } from "@/server/db";
import { startEventsStream } from "@/server/eventsStream";
import { createWebhookDispatcher, saveWebhookConfigs } from "@/server/webhookDispatcher";
import { createShellApprovalGateway } from "./approval";
import { createAgentHub } from "./hub";

let db: ReturnType<typeof openDb>;
let hub: ReturnType<typeof createAgentHub>;
let gateway: ReturnType<typeof createShellApprovalGateway>;
const actor = { tokenId: 1, label: "token:1" };
const reader = { tokenId: 2, label: "token:2" };
const ensureNotifications = vi.fn();
const plan = {
  target: "host", agentId: "a", reason: "Compare GPU power in the next benchmark",
  steps: [{ command: "nvidia-smi -i 0 -pl 220" }, { command: "nproc" }], waitSec: 0,
} as const;
const frames: ({ type: "job.exec"; jobId: string } & AgentJobPayload)[] = [];

function connect(mode: "approval" | "full_access" = "approval") {
  const connectionId = hub.attach("a", (event) => {
    const frame = event as (typeof frames)[number];
    if (frame.type === "job.exec") frames.push(frame);
  }, () => {});
  hub.hello("a", { connectionId, mode, hostname: "gpu-host", version: "test", osInfo: "linux/arm64", capabilities: ["host", "container"], policySummary: {} });
}

function completeLast() {
  const job = frames.at(-1)!;
  hub.appendOutput("a", job.jobId, job.steps[0].stepIndex, "stdout", "ok\n");
  hub.completeJob("a", job.jobId, {
    status: "completed", steps: job.steps.map(({ stepIndex }) => ({ stepIndex, exitCode: 0, durationMs: 1, truncated: false })),
    truncated: false,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  frames.length = 0;
  ensureNotifications.mockClear();
  db = openDb(":memory:");
  runMigrations(db);
  db.prepare("INSERT INTO host_agents(id,name,token_hash,token_tail,created_at) VALUES ('a','Alpha','hash','aaaa',0)").run();
  issueApiToken(db, "AI", { scopes: ["shell"], storePlain: false });
  issueApiToken(db, "Reader", { scopes: ["read"], storePlain: false });
  hub = createAgentHub(db);
  gateway = createShellApprovalGateway(db, hub, { ensureNotifications });
});

afterEach(async () => {
  hub.disconnectAgent("a");
  await vi.advanceTimersByTimeAsync(0);
  vi.unstubAllEnvs();
  vi.useRealTimers();
  db.close();
});

describe("Shell approval gateway", () => {
  it("audits hard denies before looking up an Agent, requires approval for Tier 2 in approval mode, and dispatches general commands in full access", async () => {
    await expect(gateway.submit({ ...plan, steps: [{ command: "rm -rf /" }] }, actor)).rejects.toMatchObject({ code: "hard_deny" });
    expect(db.prepare("SELECT kind FROM events").all()).toEqual([{ kind: "shell.hard_denied" }]);
    connect("approval");
    const pendingTier2 = await gateway.submit({ ...plan, steps: [{ command: "systemctl status docker" }] }, actor);
    expect(pendingTier2).toMatchObject({ status: "pending_approval", summary: { highestTier: "tier2_high_risk" } });
    gateway.decideApproval(pendingTier2.approvalId, { action: "approve_with_lease", leaseScope: "command_prefix", leaseMinutes: 30 });
    expect(frames.at(-1)?.steps).toEqual([{ stepIndex: 0, command: "systemctl status docker" }]);
    completeLast();
    expect(gateway.listLeases()).toEqual([]); // Tier 2 never mints a lease
    connect("full_access");
    const fullTier2 = gateway.submit({ ...plan, steps: [{ command: "systemctl status docker" }] }, actor);
    expect(frames.at(-1)?.authorization).toBe("auto_full_access");
    expect(frames.at(-1)?.steps).toEqual([{ stepIndex: 0, command: "systemctl status docker" }]);
    completeLast();
    expect(await fullTier2).toMatchObject({ status: "completed", authorization: "auto_full_access" });
  });

  it("uses online local mode and records auto-readonly and full-access results", async () => {
    await expect(gateway.submit(plan, actor)).rejects.toMatchObject({ code: "agent_offline" });
    connect();
    const readonly = gateway.submit({ ...plan, steps: [{ command: "nproc" }] }, actor);
    expect(frames.at(-1)?.authorization).toBe("auto_readonly");
    completeLast();
    expect(await readonly).toMatchObject({ status: "completed", authorization: "auto_readonly", output: [{ stdout: "ok\n" }] });
    connect("full_access");
    const full = gateway.submit(plan, actor);
    expect(frames.at(-1)?.authorization).toBe("auto_full_access");
    completeLast();
    expect(await full).toMatchObject({ status: "completed", authorization: "auto_full_access" });
    expect(gateway.listApprovals({ tokenId: 2 })).toEqual([]);
  });

  it("wakes the long-poll on partial approval, scopes polling and dispatches once", async () => {
    connect();
    const waiting = gateway.submit({ ...plan, waitSec: 45 }, actor);
    const [pending] = gateway.listApprovals({ pendingOnly: true });
    expect(ensureNotifications).toHaveBeenCalledOnce();
    expect(db.prepare("SELECT kind FROM events WHERE kind = 'shell.approval_requested'").all()).toHaveLength(1);
    expect(() => gateway.poll(pending.id, reader)).toThrowError(expect.objectContaining({ code: "approval_not_found" }));
    await expect(gateway.submit(plan, actor)).rejects.toMatchObject({ code: "pending_limit", details: { approvalId: pending.id } });
    gateway.decideApproval(pending.id, { action: "approve_once", approvedIndices: [1] });
    expect(() => gateway.decideApproval(pending.id, { action: "approve_once" })).toThrowError(expect.objectContaining({ code: "approval_already_decided" }));
    expect(frames).toHaveLength(1);
    expect(frames[0].steps).toEqual([{ stepIndex: 1, argv: ["nproc"] }]);
    completeLast();
    expect(await waiting).toMatchObject({ status: "completed", approvalId: pending.id, output: [{ stepIndex: 1, stdout: "ok\n" }] });
    expect(gateway.poll(pending.id, actor)).toMatchObject({ status: "completed" });
  });

  it("publishes the approval event to SSE and sends one webhook even across a slow dispatch", async () => {
    connect();
    const send = vi.fn();
    const stream = startEventsStream({ send, comment() {} }, db, { pollMs: 10 });
    const fetchImpl = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return new Response(null, { status: 204 });
    });
    saveWebhookConfigs(db, [{ id: "notify", type: "custom", url: "https://webhook.test", enabled: true, kinds: ["shell.approval_requested"] }]);
    const dispatcher = createWebhookDispatcher({ db, fetchImpl, intervalMs: 10 });
    gateway = createShellApprovalGateway(db, hub, { ensureNotifications: () => dispatcher.start() });
    try {
      const pending = await gateway.submit(plan, actor);
      await vi.advanceTimersByTimeAsync(50);
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "event", kind: "shell.approval_requested" }));
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(fetchImpl).toHaveBeenCalledWith("https://webhook.test", expect.objectContaining({ body: expect.stringContaining(pending.approvalId) }));
    } finally {
      dispatcher.stop();
      stream.stop();
    }
  });

  it("supports strict Tier 0 review, wait deadline, rejection note and approval expiry", async () => {
    connect();
    vi.stubEnv("PANEL_STRICT_TIER0_APPROVAL", "true");
    const waiting = gateway.submit({ ...plan, waitSec: 45, steps: [{ command: "nproc" }] }, actor);
    await vi.advanceTimersByTimeAsync(45_000);
    const pending = await waiting;
    expect(pending).toMatchObject({ status: "pending_approval", summary: { highestTier: "tier0_readonly" } });
    const feedback = gateway.submit({ ...plan, waitSec: 45 }, { ...reader, tokenId: null });
    const [second] = gateway.listApprovals({ tokenId: null, pendingOnly: true });
    gateway.decideApproval(second.id, { action: "reject", note: "GPU is serving a request" });
    expect(await feedback).toMatchObject({ status: "rejected", note: "GPU is serving a request" });
    await vi.advanceTimersByTimeAsync(135_000);
    expect(gateway.poll(pending.approvalId, actor)).toMatchObject({ status: "expired" });
    expect(frames).toHaveLength(0);
  });

  it("binds command leases to approved operations and revokes windows", async () => {
    connect();
    const pending = await gateway.submit(plan, actor);
    gateway.decideApproval(pending.approvalId, {
      action: "approve_with_lease", leaseScope: "command_prefix", leaseMinutes: 30, approvedIndices: [0],
    });
    completeLast();
    await vi.advanceTimersByTimeAsync(0);
    expect(gateway.listLeases()).toMatchObject([{ agentId: "a", tokenId: 1, scopeType: "command_prefix", pattern: "nvidia-smi -i 0 -pl" }]);
    const similar = { ...plan, steps: [{ command: "nvidia-smi -i 0 -pl 225" }] };
    const leased = gateway.submit(similar, actor);
    expect(frames.at(-1)?.authorization).toBe("auto_lease");
    completeLast();
    expect(await leased).toMatchObject({ status: "completed" });
    const [lease] = gateway.listLeases();
    expect(gateway.revokeLease(lease.id)).toBe(true);
    expect(gateway.listLeases()).toEqual([]);
    const second = await gateway.submit(similar, actor);
    expect(second).toMatchObject({ status: "pending_approval" });
    gateway.decideApproval(second.approvalId, { action: "approve_with_lease", leaseScope: "tier1_window", leaseMinutes: 15 });
    completeLast();
    await vi.advanceTimersByTimeAsync(0);
    expect(gateway.listLeases()).toMatchObject([{ scopeType: "tier1_window", tokenId: 1 }]);
  });

  it("detects changed approved bytes and handles dropped execution after a panel restart", async () => {
    connect();
    const pending = await gateway.submit(plan, actor);
    db.prepare("UPDATE shell_approvals SET steps_json = replace(steps_json, '220', '230') WHERE id = ?").run(pending.approvalId);
    expect(() => gateway.decideApproval(pending.approvalId, { action: "approve_once" })).toThrowError(expect.objectContaining({ code: "approval_changed" }));
    expect(frames).toHaveLength(0);
    db.prepare("UPDATE shell_approvals SET status = 'approved' WHERE id = ?").run(pending.approvalId);
    const restarted = createShellApprovalGateway(db, hub);
    expect(restarted.poll(pending.approvalId, actor)).toMatchObject({ status: "failed", error: "panel_restarted" });
  });
});
