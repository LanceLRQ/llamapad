import { parseLogsTailQuery } from "@/lib/logs-tail";
import { requireAuth } from "@/server/auth";
import { getDb } from "@/server/db";
import { getLogStore, getRuntimeService, getSharedDockerAdapter } from "@/server/locators";
import { readLogsTail } from "@/server/logsTail";
import { createModelRepo } from "@/server/repo/models";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  const db = getDb();
  const auth = await requireAuth(req, db, { requiredScope: "read" });
  if (auth instanceof Response) return auth;

  const query = parseLogsTailQuery(new URL(req.url).searchParams);
  if ("error" in query) return Response.json(query, { status: 400 });

  return Response.json(await readLogsTail(query, {
    runtime: getRuntimeService(),
    models: createModelRepo(db),
    adapter: getSharedDockerAdapter(),
    logStore: getLogStore(),
  }));
}
