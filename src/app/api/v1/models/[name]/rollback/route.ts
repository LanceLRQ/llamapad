import { z } from "zod";
import { requireAuth } from "@/server/auth";
import { ContainerConfigWriteError } from "@/server/containerGuard";
import { getDb } from "@/server/db";
import { rollbackModel } from "@/server/mcp/model-rollback";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.strictObject({
  revisionId: z.number().int().positive().optional(),
  restart: z.boolean().optional(),
  drain: z.boolean().optional(),
});

export async function POST(req: Request, ctx: { params: Promise<{ name: string }> }): Promise<Response> {
  const db = getDb();
  const auth = await requireAuth(req, db, { requiredScope: "tune" });
  if (auth instanceof Response) return auth;

  const parsed = bodySchema.safeParse(req.body === null ? {} : await req.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({
      error: "invalid_body", issues: parsed.error.issues.map(({ path, message }) => ({ path: path.join("."), message })),
    }, { status: 400 });
  }
  const { name } = await ctx.params;

  try {
    const { status, data } = await rollbackModel(db, name, auth, parsed.data);
    return Response.json(data, { status });
  } catch (error) {
    if (error instanceof ContainerConfigWriteError) return error.response;
    throw error;
  }
}
