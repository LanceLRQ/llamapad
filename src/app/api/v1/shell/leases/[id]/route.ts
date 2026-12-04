import { agentError, requireAgentAdmin } from "@/server/agent/http";
import { getShellApprovalGateway } from "@/server/locators";

export const runtime = "nodejs";

export async function DELETE(req: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const auth = await requireAgentAdmin(req);
  if (auth instanceof Response) return auth;
  const { id } = await context.params;
  const leaseId = /^\d+$/.test(id) ? Number(id) : NaN;
  if (!Number.isSafeInteger(leaseId) || !getShellApprovalGateway().revokeLease(leaseId)) return agentError("lease_not_found", 404);
  return new Response(null, { status: 204 });
}
