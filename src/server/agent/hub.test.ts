import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentJobPayload } from "@/core/shell-contract";
import { openDb, runMigrations } from "@/server/db";
import { createAgentHub } from "./hub";

let db: ReturnType<typeof openDb>;
let hub: ReturnType<typeof createAgentHub>;
const setHardwareOverlay = vi.fn();

const payload: AgentJobPayload = {
  target: "host", timeoutSec: 1, maxOutputBytes: 8, approvalId: "approval-1", authorization: "auto_readonly",
  steps: [{ stepIndex: 2, argv: ["nproc"] }],
};

function connect(agentId = "a", mode: "approval" | "full_access" = "approval") {
  const send = vi.fn();
  const close = vi.fn();
  const id = hub.attach(agentId, send, close);
  expect(send).toHaveBeenCalledWith({ type: "session.ready", connectionId: id });
  return {
    send, close, id,
    hello: (idOverride = id) => hub.hello(agentId, {
      connectionId: idOverride, mode, hostname: "host", osInfo: "linux/amd64", version: "test",
      capabilities: ["host"], policySummary: {}, hardwareOverlay: { gpuNuma: { 0: 1 } },
    }),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  setHardwareOverlay.mockClear();
  db = openDb(":memory:");
  runMigrations(db);
  const insert = db.prepare("INSERT INTO host_agents(id,name,token_hash,token_tail,status,created_at) VALUES (?,?,?,?,?,?)");
  insert.run("a", "Alpha", "a-hash", "aa00", "online", 0);
  insert.run("b", "Beta", "b-hash", "bb00", "offline", 0);
  hub = createAgentHub(db, { setHardwareOverlay });
});

afterEach(() => {
  hub.disconnectAgent("a");
  hub.disconnectAgent("b");
  db.close();
  vi.useRealTimers();
});

describe("Agent Hub", () => {
  it("applies hardware data only while a single online Agent supplies an overlay", () => {
    connect("a").hello();
    expect(setHardwareOverlay).toHaveBeenLastCalledWith({ gpuNuma: { 0: 1 } });
    connect("b").hello();
    expect(setHardwareOverlay).toHaveBeenLastCalledWith(null);
    hub.disconnectAgent("a");
    expect(setHardwareOverlay).toHaveBeenLastCalledWith({ gpuNuma: { 0: 1 } });
    hub.disconnectAgent("b");
    expect(setHardwareOverlay).toHaveBeenLastCalledWith(null);
  });

  it("requires current hello and ignores cleanup and hello from replaced streams", async () => {
    expect(hub.list()[0].status).toBe("offline");
    const old = connect();
    expect(hub.online("a")).toBeUndefined();
    expect(old.hello()).toBe(true);
    expect(setHardwareOverlay).toHaveBeenLastCalledWith({ gpuNuma: { 0: 1 } });
    const job = hub.dispatchJob("a", payload);
    const current = connect("a", "full_access");
    expect(await job).toMatchObject({ status: "failed", error: "agent_reconnected" });
    expect(old.close).toHaveBeenCalledOnce();
    expect(old.hello()).toBe(false);
    expect(current.hello()).toBe(true);
    hub.detach("a", old.id);
    expect(hub.online("a")?.mode).toBe("full_access");
    hub.disconnectAgent("a");
    expect(current.send).toHaveBeenLastCalledWith({ type: "agent.disconnect" });
    expect(hub.list()[0].status).toBe("offline");
    expect(setHardwareOverlay).toHaveBeenLastCalledWith(null);
  });

  it("rejects unrelated Agent output, preserves step indices and caps total UTF-8 output", async () => {
    const session = connect();
    session.hello();
    const result = hub.dispatchJob("a", payload);
    const { jobId } = session.send.mock.lastCall?.[0];
    expect(session.send).toHaveBeenLastCalledWith({ type: "job.exec", jobId, ...payload });
    expect(hub.appendOutput("b", jobId, 2, "stdout", "wrong agent")).toBe(false);
    expect(hub.appendOutput("a", jobId, 0, "stdout", "wrong step")).toBe(false);
    expect(hub.appendOutput("a", jobId, 2, "stdout", "显卡")).toBe(true);
    expect(hub.appendOutput("a", jobId, 2, "stderr", "abc")).toBe(true);
    const completion = { status: "completed", steps: [{ stepIndex: 2, exitCode: 0, durationMs: 2, truncated: false }], truncated: false } as const;
    expect(hub.completeJob("a", jobId, { ...completion, steps: [...completion.steps] })).toBe(true);
    expect(await result).toMatchObject({
      status: "completed", truncated: true, output: [{ stepIndex: 2, stdout: "显卡", stderr: "ab" }],
      steps: [{ stepIndex: 2, truncated: true }],
    });
    expect(hub.appendOutput("a", jobId, 2, "stdout", "late")).toBe(false);
  });

  it("sends cancellation on timeout and clears sessions whose heartbeats stop", async () => {
    const session = connect();
    session.hello();
    const result = hub.dispatchJob("a", payload);
    const { jobId } = session.send.mock.lastCall?.[0];
    await vi.advanceTimersByTimeAsync(1_000);
    expect(session.send).toHaveBeenLastCalledWith({ type: "job.cancel", jobId });
    expect(await result).toMatchObject({ status: "timed_out" });
    await vi.advanceTimersByTimeAsync(90_000);
    expect(session.close).toHaveBeenCalledOnce();
    expect(hub.online("a")).toBeUndefined();
  });
});
