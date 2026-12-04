import { authenticateAgent } from "@/server/agent/credentials";
import { agentError, helloSchema, readAgentJson } from "@/server/agent/http";
import { getDb } from "@/server/db";
import { getAgentHub } from "@/server/locators";

export const runtime = "nodejs";

export async function POST(req: Request): Promise<Response> {
  const db = getDb();
  const agentId = authenticateAgent(req, db);
  if (!agentId) return agentError("unauthorized", 401);
  const hello = helloSchema.safeParse(await readAgentJson(req));
  if (!hello.success) return agentError("invalid_body", 400);
  // Reading the body yields to other requests, including revocation of this credential.
  if (authenticateAgent(req, db) !== agentId) return agentError("unauthorized", 401);
  if (!getAgentHub().hello(agentId, hello.data)) return agentError("stale_connection", 409);
  return new Response(null, { status: 204 });
}
