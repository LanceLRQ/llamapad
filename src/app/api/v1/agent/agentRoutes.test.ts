import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as mcp } from "@/app/api/mcp/route";
import { GET as listApprovals } from "@/app/api/v1/shell/approvals/route";
import { POST as decide } from "@/app/api/v1/shell/approvals/[id]/decide/route";
import { createShellApprovalGateway } from "@/server/agent/approval";
import { createAgentHub } from "@/server/agent/hub";
import { createSession, getOrCreateSessionSecret, hashToken, issueApiToken, SESSION_COOKIE } from "@/server/auth";
import { openDb, runMigrations } from "@/server/db";
import { POST as pair } from "./pair/route";
import { POST as register } from "./register/route";
import { POST as hello } from "./hello/route";
import { GET as stream } from "./stream/route";
import { GET as list } from "./list/route";
import { DELETE as revoke } from "./[id]/route";
import { POST as output } from "./jobs/[id]/output/route";
import { POST as complete } from "./jobs/[id]/complete/route";

vi.mock("@/server/db", async (getOriginal) => ({ ...await getOriginal<typeof import("@/server/db")>(), getDb: () => db }));
vi.mock("@/server/locators", () => ({ getAgentHub: () => hub, getShellApprovalGateway: () => gateway }));

let db: ReturnType<typeof openDb>;
let hub: ReturnType<typeof createAgentHub>;
let gateway: ReturnType<typeof createShellApprovalGateway>;
let admin: HeadersInit;
let reader: HeadersInit;
let shell: HeadersInit;
const hardwareOverlay = vi.fn();
const origin = "https://panel.test";
const routeId = (id: string) => ({ params: Promise.resolve({ id }) });

function req(path: string, method = "GET", headers?: HeadersInit, body?: object) {
  return new Request(`${origin}/api/${path}`, { method, headers, body: body && JSON.stringify(body) });
}

function rpc(headers: HeadersInit, method: "tools/list" | "tools/call", params?: object) {
  return mcp(req("mcp", "POST", {
    ...headers, accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25", "content-type": "application/json",
  }, { jsonrpc: "2.0", id: 1, method, params }));
}

beforeEach(() => {
  db = openDb(":memory:");
  runMigrations(db);
  hub = createAgentHub(db, { setHardwareOverlay: hardwareOverlay });
  gateway = createShellApprovalGateway(db, hub);
  hardwareOverlay.mockClear();
  admin = { cookie: `${SESSION_COOKIE}=${createSession(getOrCreateSessionSecret(db), 60)}`, origin };
  reader = { authorization: `Bearer ${issueApiToken(db, "Reader", { scopes: ["read"], storePlain: false })}` };
  shell = { authorization: `Bearer ${issueApiToken(db, "Tuner", { scopes: ["shell"], storePlain: false })}` };
});

afterEach(() => {
  for (const agent of hub.list()) hub.disconnectAgent(agent.id);
  db.close();
});

async function pairHost(name: string) {
  const response = await pair(req("v1/agent/pair", "POST", admin));
  expect(response.status).toBe(201);
  const { pairToken, command, expiresAt } = await response.json();
  expect(pairToken).toMatch(/^lpp_[a-zA-Z0-9_-]{43}$/);
  expect(command).toContain(`--server '${origin}' --pair-token '${pairToken}'`);
  expect(expiresAt).toBeGreaterThan(Date.now());
  const registration = { pairToken, name };
  const registered = await register(req("v1/agent/register", "POST", undefined, registration));
  expect(registered.status).toBe(201);
  const { agentId, token } = await registered.json() as { agentId: string; token: string };
  const stored = db.prepare("SELECT token_hash, token_tail FROM host_agents WHERE id = ?").get(agentId);
  expect(stored).toEqual({ token_hash: hashToken(token), token_tail: token.slice(-4) });
  expect((await register(req("v1/agent/register", "POST", undefined, registration))).status).toBe(401);
  return { agentId, bearer: { authorization: `Bearer ${token}` } };
}

async function nextFrame(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const { value, done } = await reader.read();
  expect(done).toBe(false);
  const frame = new TextDecoder().decode(value);
  expect(frame).toMatch(/^data: .+\n\n$/);
  return JSON.parse(frame.slice(6));
}

describe("Host Agent + MCP routes", () => {
  it("requires a session for pairing, and rejects reused or expired pair codes", async () => {
    expect((await pair(req("v1/agent/pair", "POST", shell))).status).toBe(401);
    expect((await pair(req("v1/agent/pair", "POST", { ...admin, origin: "https://other.test" }))).status).toBe(403);
    expect((await stream(req("v1/agent/stream", "GET", reader))).status).toBe(401);
    const { pairToken } = await (await pair(req("v1/agent/pair", "POST", admin))).json();
    db.prepare("UPDATE agent_pair_tokens SET expires_at = 0").run();
    expect((await register(req("v1/agent/register", "POST", undefined, { pairToken }))).status).toBe(401);
    await pairHost("GPU Node");
  });

  it("uses the browser-facing origin when Next reports its internal listener", async () => {
    const response = await pair(new Request("http://localhost:3000/api/v1/agent/pair", {
      method: "POST", headers: { ...admin, host: "panel.test:8443", origin: "https://panel.test:8443", "x-forwarded-proto": "https" },
    }));
    expect(response.status).toBe(201);
    expect((await response.json()).command).toContain("--server 'https://panel.test:8443'");
  });

  it("dispatches a fixed-argv probe over SSE only for shell-scoped tokens", async () => {
    const { agentId, bearer } = await pairHost("GPU Node");
    const outsider = await pairHost("Other Node");
    const streamResponse = await stream(req("v1/agent/stream", "GET", bearer));
    const streamReader = streamResponse.body!.getReader();
    const ready = await nextFrame(streamReader);
    const overlay = { blockDevices: [{ name: "sda", sizeBytes: 50, rotational: true }] };
    const helloBody = {
      connectionId: ready.connectionId, hostname: "host", osInfo: "linux/amd64", capabilities: ["host"],
      mode: "approval", version: "test", policySummary: { allowlistedArgv: true }, hardwareOverlay: overlay,
    };
    expect((await hello(req("v1/agent/hello", "POST", outsider.bearer, helloBody))).status).toBe(409);
    expect((await hello(req("v1/agent/hello", "POST", bearer, helloBody))).status).toBe(204);
    expect(hardwareOverlay).toHaveBeenLastCalledWith(overlay);
    expect(await (await list(req("v1/agent/list", "GET", reader))).json()).toMatchObject({ agents: expect.arrayContaining([expect.objectContaining({ id: agentId, status: "online" })]) });

    const names = async (token: HeadersInit) => (await (await rpc(token, "tools/list")).json()).result.tools
      .map(({ name }: { name: string }) => name).filter((name: string) => name.startsWith("shell_")).sort();
    expect(await names(reader)).toEqual([]);
    expect(await names(shell)).toEqual(["shell_exec_batch", "shell_exec_poll", "shell_list_agents", "shell_run_preset"]);
    const pending = rpc(shell, "tools/call", { name: "shell_run_preset", arguments: { preset: "mem_hugepages", agentId } });
    const job = await nextFrame(streamReader);
    expect(job).toMatchObject({ type: "job.exec", authorization: "auto_readonly", steps: [{ stepIndex: 0, argv: ["cat", "/proc/meminfo"] }] });
    const chunk = { stepIndex: 0, stream: "stdout", chunk: "HugePages_Total: 12\n" };
    expect((await output(req("v1/agent/jobs/demo/output", "POST", outsider.bearer, chunk), routeId(job.jobId))).status).toBe(404);
    expect((await output(req("v1/agent/jobs/demo/output", "POST", bearer, chunk), routeId(job.jobId))).status).toBe(204);
    const result = { status: "completed", truncated: false, steps: [{ stepIndex: 0, exitCode: 0, durationMs: 1, truncated: false }] };
    expect((await complete(req("v1/agent/jobs/demo/complete", "POST", bearer, result), routeId(job.jobId))).status).toBe(204);
    expect(await (await pending).json()).toMatchObject({ result: { structuredContent: { status: "completed", output: [{ stdout: chunk.chunk }] } } });
    expect((await revoke(req("v1/agent/demo", "DELETE", shell), routeId(agentId))).status).toBe(401);
    expect((await revoke(req("v1/agent/demo", "DELETE", admin), routeId(agentId))).status).toBe(204);
    expect(await nextFrame(streamReader)).toEqual({ type: "agent.disconnect" });
    expect((await streamReader.read()).done).toBe(true);
    expect((await stream(req("v1/agent/stream", "GET", bearer))).status).toBe(401);
    expect(hardwareOverlay).toHaveBeenLastCalledWith(null);
  });

  it("scopes approval reads and accepts decisions only from sessions", async () => {
    const { agentId, bearer } = await pairHost("GPU Node");
    const connection = (await stream(req("v1/agent/stream", "GET", bearer))).body!.getReader();
    const { connectionId } = await nextFrame(connection);
    expect((await hello(req("v1/agent/hello", "POST", bearer, {
      connectionId, hostname: "host", osInfo: "linux", capabilities: ["host"], version: "test", mode: "approval", policySummary: {},
    }))).status).toBe(204);
    const submitted = await rpc(shell, "tools/call", { name: "shell_exec_batch", arguments: {
      agentId, target: "host", steps: [{ command: "nvidia-smi -i 0 -pl 220" }], reason: "Test power cap", waitSec: 0,
    } });
    const { approvalId } = (await submitted.json()).result.structuredContent;
    expect(await (await listApprovals(req("v1/shell/approvals", "GET", reader))).json()).toEqual({ approvals: [] });
    expect(await (await listApprovals(req("v1/shell/approvals?status=pending", "GET", admin))).json())
      .toMatchObject({ approvals: [{ id: approvalId, status: "pending", agentName: "GPU Node" }] });
    const decision = { action: "reject", note: "Wait until maintenance" };
    expect((await decide(req("v1/shell/approvals/demo/decide", "POST", shell, decision), routeId(approvalId))).status).toBe(401);
    expect((await decide(req("v1/shell/approvals/demo/decide", "POST", admin, decision), routeId(approvalId))).status).toBe(200);
    const poll = await rpc(shell, "tools/call", { name: "shell_exec_poll", arguments: { approvalId } });
    expect(await poll.json()).toMatchObject({ result: { structuredContent: { status: "rejected", note: decision.note } } });
    await connection.cancel();
    expect(hub.online(agentId)).toBeUndefined();
  });
});
