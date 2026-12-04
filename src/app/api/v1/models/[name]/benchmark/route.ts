import { requireAuth } from "@/server/auth";
import { getDb } from "@/server/db";
import { benchmarkBodySchema, benchmarkModel } from "@/server/mcp/model-benchmark";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request, ctx: { params: Promise<{ name: string }> }): Promise<Response> {
  const db = getDb();
  const auth = await requireAuth(req, db, { requiredScope: "tune" });
  if (auth instanceof Response) return auth;

  const parsed = benchmarkBodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({
      error: "invalid_body", issues: parsed.error.issues.map(({ path, message }) => ({ path: path.join("."), message })),
    }, { status: 400 });
  }
  const { name } = await ctx.params;
  const { status, data } = await benchmarkModel(db, name, parsed.data);
  return Response.json(data, { status });
}
