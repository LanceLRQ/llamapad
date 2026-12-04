import { agentError, requireAgentAdmin } from "@/server/agent/http";
import { getDb } from "@/server/db";
import { recordEvent } from "@/server/events";
import { getAgentHub } from "@/server/locators";

export const runtime = "nodejs";

export async function DELETE(req: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const auth = await requireAgentAdmin(req);
  if (auth instanceof Response) return auth;
  const { id } = await context.params;
  const db = getDb();
  if (!db.prepare("DELETE FROM host_agents WHERE id = ?").run(id).changes) return agentError("agent_not_found", 404);
  getAgentHub().disconnectAgent(id);
  recordEvent(db, "agent.revoked", JSON.stringify({ agentId: id }));
  return new Response(null, { status: 204 });
}
