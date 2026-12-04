import { z } from "zod";
import { agentError } from "@/server/agent/http";
import { requireAuth } from "@/server/auth";
import { getDb } from "@/server/db";
import { getShellApprovalGateway } from "@/server/locators";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const limitSchema = z.coerce.number().int().min(1).max(100);

export async function GET(req: Request): Promise<Response> {
  const auth = await requireAuth(req, getDb(), { requiredScope: "read" });
  if (auth instanceof Response) return auth;
  const params = new URL(req.url).searchParams;
  const status = params.get("status");
  const limit = limitSchema.safeParse(params.get("limit") ?? 30);
  if (!limit.success || (status !== null && status !== "pending")) return agentError("invalid_query", 400);
  const approvals = getShellApprovalGateway().listApprovals({
    tokenId: auth.kind === "session" ? undefined : auth.tokenId,
    pendingOnly: status === "pending", limit: limit.data,
  });
  return Response.json({ approvals }, { headers: { "Cache-Control": "no-store" } });
}
