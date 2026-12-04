import { ShellApprovalError } from "@/server/agent/approval";
import { agentError, decisionSchema, readAgentJson, requireAgentAdmin } from "@/server/agent/http";
import { getShellApprovalGateway } from "@/server/locators";

export const runtime = "nodejs";

export async function POST(req: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const auth = await requireAgentAdmin(req);
  if (auth instanceof Response) return auth;
  const result = decisionSchema.safeParse(await readAgentJson(req));
  if (!result.success) return agentError("invalid_body", 400);
  const { id } = await context.params;
  try {
    return Response.json({ approval: getShellApprovalGateway().decideApproval(id, result.data) });
  } catch (error) {
    if (error instanceof ShellApprovalError) return agentError(error.code, error.httpStatus, error.details);
    throw error;
  }
}
