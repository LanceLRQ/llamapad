import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import {
  MAX_SHELL_OUTPUT_BYTES, MAX_SHELL_TIMEOUT_SEC,
  type AgentJobCompletion, type AgentJobPayload, type AgentMode, type HostAgentView, type ShellJobResult,
} from "@/core/shell-contract";
import { recordEvent } from "@/server/events";
import type { HostAgentHardwareOverlay } from "@/server/hardwareProbe";

export interface AgentHello {
  connectionId: string;
  mode: AgentMode;
  hostname: string;
  osInfo: string;
  version: string;
  capabilities: string[];
  policySummary: Record<string, unknown>;
  hardwareOverlay?: HostAgentHardwareOverlay | null;
}

interface ActiveAgentSession {
  id: string;
  agentId: string;
  send: (event: unknown) => void;
  close: () => void;
  hello?: AgentHello;
  expiry: ReturnType<typeof setTimeout>;
}

interface RunningJob {
  session: ActiveAgentSession;
  remainingBytes: number;
  output: Map<number, { stepIndex: number; stdout: string; stderr: string }>;
  truncated: Set<number>;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: ShellJobResult) => void;
}

type AgentRow = Omit<HostAgentView, "capabilities" | "policySummary"> & {
  capabilitiesJson: string | null;
  policySummaryJson: string | null;
};

export type AgentHub = ReturnType<typeof createAgentHub>;

export function createAgentHub(
  db: Database.Database,
  { setHardwareOverlay = () => {}, now = Date.now }: {
    setHardwareOverlay?: (overlay: HostAgentHardwareOverlay | null) => void;
    now?: () => number;
  } = {},
) {
  const sessions = new Map<string, ActiveAgentSession>();
  const jobs = new Map<string, RunningJob>();
  const offline = db.prepare("UPDATE host_agents SET status = 'offline' WHERE id = ?");
  const storeHello = db.prepare(`UPDATE host_agents SET hostname = ?, os_info = ?, version = ?, mode = ?,
    capabilities_json = ?, policy_summary_json = ?, status = 'online', last_seen_at = ? WHERE id = ?`);
  const selectAgents = db.prepare(`SELECT id, name, mode, hostname, os_info AS osInfo, version, status,
    capabilities_json AS capabilitiesJson, policy_summary_json AS policySummaryJson,
    last_seen_at AS lastSeenAt, created_at AS createdAt FROM host_agents ORDER BY created_at, id`);
  // After a panel restart, only a new authenticated hello can restore online status.
  db.prepare("UPDATE host_agents SET status = 'offline' WHERE status = 'online'").run();

  function updateOverlay(): void {
    // GPU indices are local to each host. Only merge an unambiguous overlay.
    const overlays = [...sessions.values()].flatMap(({ hello }) => hello?.hardwareOverlay ? [hello.hardwareOverlay] : []);
    setHardwareOverlay(overlays.length === 1 ? overlays[0] : null);
  }

  function finish(jobId: string, job: RunningJob, result: AgentJobCompletion): void {
    jobs.delete(jobId);
    clearTimeout(job.timer);
    job.resolve({
      ...result,
      truncated: result.truncated || job.truncated.size > 0,
      steps: result.steps.map((step) => ({ ...step, truncated: step.truncated || job.truncated.has(step.stepIndex) })),
      output: [...job.output.values()],
    });
  }

  function closeSession(session: ActiveAgentSession, reason: string): void {
    if (sessions.get(session.agentId) !== session) return;
    sessions.delete(session.agentId);
    clearTimeout(session.expiry);
    session.close();
    offline.run(session.agentId);
    for (const [jobId, job] of jobs) {
      if (job.session === session) finish(jobId, job, { status: "failed", error: reason, steps: [], truncated: false });
    }
    if (session.hello) {
      updateOverlay();
      recordEvent(db, "agent.offline", JSON.stringify({ agentId: session.agentId, reason }));
    }
  }

  return {
    attach(agentId: string, send: (event: unknown) => void, close: () => void): string {
      const previous = sessions.get(agentId);
      if (previous) closeSession(previous, "agent_reconnected");
      const session: ActiveAgentSession = {
        id: randomUUID(), agentId, send, close,
        expiry: setTimeout(() => closeSession(session, "agent_heartbeat_expired"), 90_000).unref(),
      };
      sessions.set(agentId, session);
      send({ type: "session.ready", connectionId: session.id });
      return session.id;
    },
    detach(agentId: string, connectionId: string): void {
      const session = sessions.get(agentId);
      if (session?.id === connectionId) closeSession(session, "agent_offline");
    },
    disconnectAgent(agentId: string): boolean {
      const session = sessions.get(agentId);
      if (!session) return offline.run(agentId).changes > 0;
      session.send({ type: "agent.disconnect" });
      closeSession(session, "agent_disconnected");
      return true;
    },
    hello(agentId: string, hello: AgentHello): boolean {
      const session = sessions.get(agentId);
      if (!session || session.id !== hello.connectionId) return false;
      const previous = session.hello;
      session.hello = {
        ...hello, hardwareOverlay: hello.hardwareOverlay === undefined ? previous?.hardwareOverlay : hello.hardwareOverlay,
      };
      clearTimeout(session.expiry);
      session.expiry = setTimeout(() => closeSession(session, "agent_heartbeat_expired"), 90_000).unref();
      storeHello.run(hello.hostname, hello.osInfo, hello.version, hello.mode, JSON.stringify(hello.capabilities),
        JSON.stringify(hello.policySummary), now(), agentId);
      updateOverlay();
      if (!previous || previous.mode !== hello.mode) {
        recordEvent(db, "agent.online", JSON.stringify({ agentId, mode: hello.mode }));
      }
      return true;
    },
    online(agentId: string): AgentHello | undefined {
      return sessions.get(agentId)?.hello;
    },
    list(): HostAgentView[] {
      return (selectAgents.all() as AgentRow[]).map(({ capabilitiesJson, policySummaryJson, ...agent }) => ({
        ...agent, capabilities: capabilitiesJson ? JSON.parse(capabilitiesJson) : [],
        policySummary: policySummaryJson ? JSON.parse(policySummaryJson) : null,
      }));
    },
    dispatchJob(agentId: string, payload: AgentJobPayload): Promise<ShellJobResult> {
      const session = sessions.get(agentId);
      if (!session?.hello) {
        return Promise.resolve({ status: "failed", error: "agent_offline", steps: [], output: [], truncated: false });
      }
      const jobId = randomUUID();
      const maxOutputBytes = Math.min(payload.maxOutputBytes ?? MAX_SHELL_OUTPUT_BYTES, MAX_SHELL_OUTPUT_BYTES);
      const timeoutSec = Math.min(payload.timeoutSec, MAX_SHELL_TIMEOUT_SEC);
      return new Promise((resolve) => {
        const job: RunningJob = {
          session, resolve, remainingBytes: maxOutputBytes, truncated: new Set(),
          output: new Map(payload.steps.map(({ stepIndex }) => [stepIndex, { stepIndex, stdout: "", stderr: "" }])),
          timer: setTimeout(() => {
            session.send({ type: "job.cancel", jobId });
            finish(jobId, job, { status: "timed_out", steps: [], truncated: false });
          }, timeoutSec * 1_000).unref(),
        };
        jobs.set(jobId, job);
        session.send({ ...payload, type: "job.exec", jobId, timeoutSec, maxOutputBytes });
      });
    },
    appendOutput(agentId: string, jobId: string, stepIndex: number, stream: "stdout" | "stderr", chunk: string): boolean {
      const job = jobs.get(jobId);
      const output = job?.output.get(stepIndex);
      if (!job || job.session.agentId !== agentId || !output) return false;
      const bytes = Buffer.from(chunk);
      let end = Math.min(bytes.length, job.remainingBytes);
      if (end < bytes.length) {
        // A clipped chunk may end in the middle of a UTF-8 codepoint.
        while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
        job.truncated.add(stepIndex);
        job.remainingBytes = 0;
      } else {
        job.remainingBytes -= end;
      }
      output[stream] += bytes.subarray(0, end).toString("utf8");
      return true;
    },
    completeJob(agentId: string, jobId: string, result: AgentJobCompletion): boolean {
      const job = jobs.get(jobId);
      if (!job || job.session.agentId !== agentId) return false;
      const indices = new Set(result.steps.map(({ stepIndex }) => stepIndex));
      if (indices.size !== result.steps.length || result.steps.some(({ stepIndex }) => !job.output.has(stepIndex))) return false;
      finish(jobId, job, result);
      return true;
    },
  };
}
