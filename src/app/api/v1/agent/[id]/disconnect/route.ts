import { agentError, requireAgentAdmin } from "@/server/agent/http";
import { getAgentHub } from "@/server/locators";

export const runtime = "nodejs";

export async function POST(req: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const auth = await requireAgentAdmin(req);
  if (auth instanceof Response) return auth;
  const { id } = await context.params;
  if (!getAgentHub().disconnectAgent(id)) return agentError("agent_not_found", 404);
  return new Response(null, { status: 204 });
}
