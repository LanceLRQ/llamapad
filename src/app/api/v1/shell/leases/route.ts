import { requireAuth } from "@/server/auth";
import { getDb } from "@/server/db";
import { getShellApprovalGateway } from "@/server/locators";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  const auth = await requireAuth(req, getDb(), { requiredScope: "read" });
  if (auth instanceof Response) return auth;
  const leases = getShellApprovalGateway().listLeases(auth.kind === "session" ? undefined : auth.tokenId);
  return Response.json({ leases }, { headers: { "Cache-Control": "no-store" } });
}
