import { requireAuth } from "@/server/auth";
import { getDb } from "@/server/db";
import { getAgentHub } from "@/server/locators";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  const auth = await requireAuth(req, getDb(), { requiredScope: "read" });
  if (auth instanceof Response) return auth;
  return Response.json({ agents: getAgentHub().list() }, { headers: { "Cache-Control": "no-store" } });
}
