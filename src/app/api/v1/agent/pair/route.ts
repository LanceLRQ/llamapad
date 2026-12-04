import { z } from "zod";
import { issueAgentPairToken } from "@/server/agent/credentials";
import { agentError, readAgentJson, requireAgentAdmin } from "@/server/agent/http";
import { getDb } from "@/server/db";

export const runtime = "nodejs";

const input = z.strictObject({ note: z.string().trim().max(200).optional() });

export async function POST(req: Request): Promise<Response> {
  const auth = await requireAgentAdmin(req);
  if (auth instanceof Response) return auth;
  const body = input.safeParse(await readAgentJson(req));
  if (!body.success) return agentError("invalid_body", 400);
  const pair = issueAgentPairToken(getDb(), body.data.note ?? null);
  const command = `llamapad agent install --server '${auth.publicOrigin}' --pair-token '${pair.pairToken}'`;
  return Response.json({ ...pair, command }, { status: 201, headers: { "Cache-Control": "no-store" } });
}
