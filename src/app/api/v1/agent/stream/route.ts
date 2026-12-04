import { authenticateAgent } from "@/server/agent/credentials";
import { agentError } from "@/server/agent/http";
import { getDb } from "@/server/db";
import { getAgentHub } from "@/server/locators";
import { sseResponse } from "@/server/sse";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  const agentId = authenticateAgent(req, getDb());
  if (!agentId) return agentError("unauthorized", 401);

  const hub = getAgentHub();
  let detach: () => void;
  return sseResponse((session, controller) => {
    const connectionId = hub.attach(agentId, session.send, () => {
      req.signal.removeEventListener("abort", detach);
      controller.close();
    });
    detach = () => hub.detach(agentId, connectionId);
    if (req.signal.aborted) detach();
    else req.signal.addEventListener("abort", detach, { once: true });
  }, () => detach());
}
