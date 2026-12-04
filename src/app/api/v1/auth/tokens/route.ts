import { NextResponse } from "next/server";
import { z } from "zod";
import { LEGACY_TOKEN_SCOPES, scopesSchema } from "@/core/scopes";
import { issueApiToken, listApiTokens, requireAuth } from "@/server/auth";
import { getDb } from "@/server/db";
import { recordEvent } from "@/server/events";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const tokenOptionsSchema = z.object({
  scopes: scopesSchema.optional(),
  expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
});

/** GET /api/v1/auth/tokens：列出已签发的 token（不回明文，只给尾 4 位供对照）。仅 session。 */
export async function GET(req: Request): Promise<Response> {
  const db = getDb();
  const auth = await requireAuth(req, db, { allowBearer: false });
  if (auth instanceof Response) return auth;
  return NextResponse.json({ tokens: listApiTokens(db) });
}

/**
 * POST /api/v1/auth/tokens  body { name?, storePlain?, scopes?, expiresInDays? }：签发 API token。
 * 仅接受 session（allowBearer:false）——防止持有泄漏 token 者用它自我续命（token 生 token）。
 * 明文 token 只在本次响应出现一次；storePlain 严格等于 true 才把明文一并存进
 * api_tokens.token_plain（换取设置页可反复查看/复制），缺省或任何非 true 的值都按
 * false 处理——安全默认，不存明文时之后只能吊销重发，库里只留 sha256 哈希。
 */
export async function POST(req: Request): Promise<Response> {
  const db = getDb();
  const auth = await requireAuth(req, db, { allowBearer: false });
  if (auth instanceof Response) return auth;

  const body = (await req.json().catch(() => null)) as { name?: unknown; storePlain?: unknown } | null;
  const options = tokenOptionsSchema.safeParse(body ?? {});
  if (!options.success) {
    return NextResponse.json({
      error: "invalid_body",
      issues: options.error.issues.map(({ path, message }) => ({ path: path.join("."), message })),
    }, { status: 400 });
  }

  const name =
    typeof body?.name === "string" && body.name.trim().length > 0 ? body.name.trim() : null;
  const storePlain = body?.storePlain === true;
  const { scopes = [...LEGACY_TOKEN_SCOPES], expiresInDays } = options.data;
  const expiresAt = expiresInDays == null ? null : Date.now() + expiresInDays * 86_400_000;

  const token = issueApiToken(db, name, { storePlain, scopes, expiresAt });
  recordEvent(db, "auth.token_issue", `签发 API Token「${name ?? "未命名"}」（${scopes.join("、")}）`);
  return NextResponse.json({ token, name }, { status: 201 });
}
