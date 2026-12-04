import { authenticateAgent } from "@/server/agent/credentials";
import { agentError, outputSchema, readAgentJson } from "@/server/agent/http";
import { getDb } from "@/server/db";
import { getAgentHub } from "@/server/locators";

export const runtime = "nodejs";

export async function POST(req: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const agentId = authenticateAgent(req, getDb());
  if (!agentId) return agentError("unauthorized", 401);
  const result = outputSchema.safeParse(await readAgentJson(req));
  if (!result.success) return agentError("invalid_body", 400);
  const { id } = await context.params;
  const { stepIndex, stream, chunk } = result.data;
  if (!getAgentHub().appendOutput(agentId, id, stepIndex, stream, chunk)) return agentError("job_not_found", 404);
  return new Response(null, { status: 204 });
}
