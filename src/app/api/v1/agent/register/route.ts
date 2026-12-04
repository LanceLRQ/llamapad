import { z } from "zod";
import { PAIR_TOKEN_PATTERN, registerAgent } from "@/server/agent/credentials";
import { agentError, readAgentJson } from "@/server/agent/http";
import { getDb } from "@/server/db";

export const runtime = "nodejs";

const input = z.strictObject({ pairToken: z.string().regex(PAIR_TOKEN_PATTERN), name: z.string().trim().min(1).max(100).optional() });

export async function POST(req: Request): Promise<Response> {
  const body = input.safeParse(await readAgentJson(req));
  if (!body.success) return agentError("invalid_body", 400);
  const agent = registerAgent(getDb(), body.data.pairToken, body.data.name ?? "Host Agent");
  if (!agent) return agentError("invalid_pair_token", 401);
  return Response.json(agent, { status: 201, headers: { "Cache-Control": "no-store" } });
}
