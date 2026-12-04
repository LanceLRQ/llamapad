import type Database from "better-sqlite3";
import {
  createHmac,
  randomBytes,
  scrypt as scryptCallback,
  createHash,
  timingSafeEqual,
} from "node:crypto";
import { promisify } from "node:util";
import { ALL_SCOPES, expandScopes, LEGACY_TOKEN_SCOPES, parseStoredScopes, type Scope } from "@/core/scopes";

import { recordEvent } from "./events";

/**
 * 鉴权核心（M0 Task 7）
 *
 * 三类凭证：
 * - 管理员密码：scrypt 哈希存 admins 表
 * - 面板 session：HMAC 自包含 token（cookie `llamapad_session`）
 * - API token：`lp_` 前缀，sha256 哈希总是入库（requireAuth 比对与 UNIQUE 约束的依据）；
 *   明文是否一并入库（api_tokens.token_plain）由签发时用户选择，换取设置页可反复查看，
 *   见 issueApiToken
 */

/** scrypt 参数（OWASP 推荐量级：2^14 / 8 / 1，keylen 64 字节）。
 *  序列化格式固定为 `scrypt$saltHex$hashHex`，不含参数字段——调参即换格式（加版本前缀），当前无需。 */
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 } as const;
const SCRYPT_KEYLEN = 64;

// 取舍：用 promisify 的异步 scrypt 而非 scryptSync——KDF 单次耗时几十毫秒，
// route handler 本就是异步上下文，避免阻塞 Node 事件循环（登录/引导期的并发下载不受影响）。
const scrypt = promisify(scryptCallback) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: typeof SCRYPT_PARAMS,
) => Promise<Buffer>;

/** settings 表中 session 签名密钥的键 */
const SESSION_SECRET_KEY = "session_secret";

/** session cookie 名 */
export const SESSION_COOKIE = "llamapad_session";

/** session 默认有效期：7 天（秒） */
export const SESSION_TTL_SEC = 7 * 24 * 60 * 60;

// ---------- 密码哈希 ----------

/** 生成 `scrypt$<saltHex>$<hashHex>`；盐为 16 字节随机，每次哈希独立 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS);
  return `scrypt$${salt.toString("hex")}$${derived.toString("hex")}`;
}

/** 校验密码；stored 格式非法时返回 false（拒绝但不抛非预期异常） */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, saltHex, hashHex] = parts;
  // hex 合法性前置检查，避免 Buffer.from 静默吞掉非法字符
  if (!/^[0-9a-f]+$/.test(saltHex) || !/^[0-9a-f]+$/.test(hashHex)) return false;
  try {
    const derived = await scrypt(
      password,
      Buffer.from(saltHex, "hex"),
      Buffer.from(hashHex, "hex").length, // 与存量哈希等长，防长度不匹配抛错
      SCRYPT_PARAMS,
    );
    return derived.length === Buffer.from(hashHex, "hex").length &&
      timingSafeEqual(derived, Buffer.from(hashHex, "hex"));
  } catch {
    return false;
  }
}

// ---------- session ----------

/**
 * 签发自包含 session token：`${exp}.${hmacHex}`。
 *
 * 签名覆盖内容：HMAC-SHA256(secret, String(exp)) —— 即只对"过期时刻的十进制字符串"签名。
 * 说明：单管理员面板，token 不携带身份/角色等声明（唯一主体就是 admin），因此无需签名负载；
 * HMAC 保证 exp 不可篡改（改 exp 必然导致签名失配），过期即失效。
 * 已知边界：token 无服务端状态，吊销只能靠轮换 session_secret（settings 表改值后全部 session 失效）。
 */
export function createSession(secret: string, ttlSec: number): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const hmac = createHmac("sha256", secret).update(String(exp)).digest("hex");
  return `${exp}.${hmac}`;
}

/** 校验 session token；未过期返回 { ok: true, exp }，过期/篡改/格式错返回 null */
export function verifySession(
  token: string,
  secret: string,
): { ok: true; exp: number } | null {
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const expStr = token.slice(0, dot);
  const hmacHex = token.slice(dot + 1);
  if (!/^\d+$/.test(expStr) || !/^[0-9a-f]{64}$/.test(hmacHex)) return null;

  const expected = createHmac("sha256", secret).update(expStr).digest("hex");
  if (!timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(hmacHex, "hex"))) return null;

  const exp = Number(expStr);
  // exp <= 当前秒即视为过期（含 ttl=0 签发当刻）
  if (exp <= Math.floor(Date.now() / 1000)) return null;
  return { ok: true, exp };
}

// ---------- API token ----------

/** 生成 `lp_` + 43 位 base64url（= 32 字节熵）明文 token */
export function generateApiToken(): string {
  return `lp_${randomBytes(32).toString("base64url")}`; // 32B → base64url 恰 43 字符无 padding
}

/** sha256 hex，用于入库比对 */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** issueApiToken 的可选项 */
export interface IssueApiTokenOptions {
  /** 明文是否一并入库（api_tokens.token_plain）：true 换取设置页可反复查看/复制，
   *  false 时 token_plain 写 NULL，签发响应仍会一次性返回明文，但之后无从再查看，
   *  只能吊销重发。必填不设缺省：存不存明文是用户的选择，调用方必须显式表态。 */
  storePlain: boolean;
  scopes?: Scope[];
  /** Unix 毫秒，null 表示永不过期。 */
  expiresAt?: number | null;
}

/** 签发 API token 并入库（sha256 哈希 + 明文尾 4 位 + 视 storePlain 而定的明文）；
 *  返回明文供签发响应展示——无论 storePlain 是否为 true，这次返回都是唯一一次机会。
 *  签发/入库原本内联在 POST /auth/tokens，M5 提取到此处供 route 与测试共用。 */
export function issueApiToken(
  db: Database.Database,
  name: string | null,
  options: IssueApiTokenOptions,
): string {
  const token = generateApiToken();
  db.prepare(
    `INSERT INTO api_tokens(token_hash, name, created_at, token_tail, token_plain, scopes, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    hashToken(token),
    name,
    Date.now(),
    token.slice(-4),
    options.storePlain ? token : null,
    JSON.stringify(options.scopes ?? LEGACY_TOKEN_SCOPES),
    options.expiresAt ?? null,
  );
  return token;
}

/** 取某个 token 的明文；id 不存在或 token_plain 为 NULL（v18 之前签发的历史行）都返回 null，
 *  route 侧对这两种情况统一给 404，不额外区分。 */
export function getApiTokenPlain(db: Database.Database, id: number): string | null {
  const row = db.prepare("SELECT token_plain FROM api_tokens WHERE id = ?").get(id) as
    | { token_plain: string | null }
    | undefined;
  return row?.token_plain ?? null;
}

/** API token 列表行：明文与完整哈希都不出库，只给可辨识的尾 4 位 */
export interface ApiTokenRow {
  id: number;
  name: string | null;
  createdAt: string;
  /** 明文尾 4 位，供用户对照自己手里的 token */
  tail: string;
  /** 是否可查看明文——只是标记，不是明文本身。token_tail 是 v4 就加的列，v4~v17 之间
   *  签发的行 tail 非空但没有 token_plain，不能用 tail 是否为空来判定能不能查看，
   *  必须单独看 token_plain 是否为 NULL。 */
  hasPlain: boolean;
  scopes: Scope[];
  expiresAt: string | null;
  lastUsedAt: string | null;
}

/** 列表接口/SSR 装配继续不带明文——按需取（设置页展开时单独 GET 一行）而非在这里
 *  一并返回，是不让全部密钥都出现在每次设置页渲染的 HTML 里。SELECT 只取
 *  `token_plain IS NOT NULL` 这个布尔判定，不取 token_plain 本身，这条取舍不因
 *  hasPlain 的加入而改变。 */
export function listApiTokens(db: Database.Database): ApiTokenRow[] {
  const rows = db
    .prepare(
      `SELECT id, name, created_at, token_tail, token_plain IS NOT NULL AS has_plain,
              scopes, expires_at, last_used_at
       FROM api_tokens ORDER BY id DESC`,
    )
    .all() as {
    id: number;
    name: string | null;
    created_at: number;
    token_tail: string | null;
    has_plain: number;
    scopes: string | null;
    expires_at: number | null;
    last_used_at: number | null;
  }[];
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    createdAt: new Date(r.created_at).toISOString(),
    tail: r.token_tail ?? "",
    hasPlain: r.has_plain === 1,
    scopes: parseStoredScopes(r.scopes),
    expiresAt: r.expires_at === null ? null : new Date(r.expires_at).toISOString(),
    lastUsedAt: r.last_used_at === null ? null : new Date(r.last_used_at).toISOString(),
  }));
}

/** 吊销：删行即失效（requireAuth 每次都查表）。返回是否命中 */
export function revokeApiToken(db: Database.Database, id: number): boolean {
  return db.prepare("DELETE FROM api_tokens WHERE id = ?").run(id).changes > 0;
}

// ---------- requireAuth ----------

export interface RequireAuthOptions {
  /** 是否接受 Authorization: Bearer API token；默认 true。
   *  签发 API token 的路由传 false，避免持有泄漏 token 者自我续命（token 生 token）。 */
  allowBearer?: boolean;
  requiredScope?: Scope;
}

export type RequireAuthResult = {
  ok: true;
  kind: "session" | "token";
  tokenId?: number;
  tokenName?: string | null;
  scopes: ReadonlySet<Scope>;
} | Response;

/** 从 Request 的 Cookie 头取指定 cookie（不引入 next/headers，保持可独立单测） */
function getCookie(req: Request, name: string): string | null {
  const header = req.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return part.slice(eq + 1).trim();
      }
    }
  }
  return null;
}

function unauthorized(): Response {
  return Response.json({ error: "unauthorized" }, { status: 401 });
}

/**
 * 路由统一鉴权入口：
 * 合法 session 拥有全部权限。Bearer 校验 token 的有效期与所需权限，
 * 成功后限频记录最近使用时间。allowBearer:false 时只接受 session。
 */
export async function requireAuth(
  req: Request,
  db: Database.Database,
  options: RequireAuthOptions = {},
): Promise<RequireAuthResult> {
  const { allowBearer = true, requiredScope } = options;

  const sessionToken = getCookie(req, SESSION_COOKIE);
  if (sessionToken) {
    const secret = getOrCreateSessionSecret(db);
    if (verifySession(sessionToken, secret)) {
      return { ok: true, kind: "session", scopes: new Set(ALL_SCOPES) };
    }
  }

  if (allowBearer) {
    const authorization = req.headers.get("authorization");
    const match = authorization ? /^Bearer\s+(\S+)$/i.exec(authorization) : null;
    if (match) {
      const row = db
        .prepare("SELECT id, name, scopes, expires_at, last_used_at FROM api_tokens WHERE token_hash = ?")
        .get(hashToken(match[1])) as {
          id: number;
          name: string | null;
          scopes: string | null;
          expires_at: number | null;
          last_used_at: number | null;
        } | undefined;
      if (row) {
        const now = Date.now();
        if (row.expires_at !== null && row.expires_at <= now) {
          return Response.json({ error: "token_expired" }, { status: 401 });
        }
        const scopes = expandScopes(parseStoredScopes(row.scopes));
        if (requiredScope !== undefined && !scopes.has(requiredScope)) {
          return Response.json({ error: "forbidden", requiredScope }, { status: 403 });
        }
        const cutoff = now - 60_000;
        if (row.last_used_at === null || row.last_used_at < cutoff) {
          db.prepare("UPDATE api_tokens SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)")
            .run(now, row.id, cutoff);
        }
        return { ok: true, kind: "token", tokenId: row.id, tokenName: row.name, scopes };
      }
    }
  }

  return unauthorized();
}

// ---------- bootstrap ----------

/**
 * 取（或建）session 签名密钥：
 * - PANEL_SECRET 环境变量优先（直接返回，不写库——多实例部署时可外部固定）
 * - 否则 settings.session_secret 存在即复用；不存在则生成 32 字节 hex 写入
 * INSERT OR IGNORE + 回读保证并发下的幂等（后到者读到先到者写入的值）。
 */
export function getOrCreateSessionSecret(db: Database.Database): string {
  const fromEnv = process.env.PANEL_SECRET;
  if (fromEnv) return fromEnv;

  const existing = db
    .prepare("SELECT value FROM settings WHERE key = ?")
    .get(SESSION_SECRET_KEY) as { value: string } | undefined;
  if (existing) return existing.value;

  const secret = randomBytes(32).toString("hex");
  db.prepare("INSERT OR IGNORE INTO settings(key, value) VALUES (?, ?)").run(
    SESSION_SECRET_KEY,
    secret,
  );
  const row = db
    .prepare("SELECT value FROM settings WHERE key = ?")
    .get(SESSION_SECRET_KEY) as { value: string };
  return row.value;
}

/** admins 为空时写入密码哈希（首次 bootstrap）；非空抛错防止重复初始化覆盖既有密码 */
export async function createAdminIfEmpty(db: Database.Database, password: string): Promise<void> {
  const count = db.prepare("SELECT COUNT(*) AS c FROM admins").get() as { c: number };
  if (count.c > 0) {
    throw new Error("管理员已存在，拒绝重复 bootstrap");
  }
  const hash = await hashPassword(password);
  db.prepare("INSERT INTO admins(password_hash, created_at) VALUES (?, ?)").run(hash, Date.now());
}

/** 同步结果：未设环境变量 / 首次创建 / 与库内一致 / 已按环境变量更新 */
export type EnvPasswordSyncResult = "skipped" | "created" | "unchanged" | "updated";

/**
 * 按进程记忆同步结果（以 db 实例为键）：PANEL_ADMIN_PASSWORD 在进程生命周期内不变，
 * 同步一次即可——登录页每次渲染都会调用，不记忆就是每次都跑一遍几十毫秒的 scrypt。
 * 存的是 Promise 而非结果：启动钩子与首个登录请求并发时共享同一次同步，不会重复创建管理员。
 */
const envPasswordSyncs = new WeakMap<Database.Database, Promise<EnvPasswordSyncResult>>();

/**
 * 管理员密码以部署配置（PANEL_ADMIN_PASSWORD）为唯一真源：面板不提供改密入口，
 * 改密码 = 改 .env 后重启容器。
 * - 未设环境变量：不动（保留首启 setup 页路径，供 pnpm dev 等无 env 场景）
 * - admins 为空：按环境变量创建
 * - 与库内哈希（MIN(id) 那行）一致：不动
 * - 不一致：更新哈希，并删除 settings.session_secret 让全部登录会话失效（改密通常意味着
 *   怀疑泄露）；设了 PANEL_SECRET 时密钥外部固定无法轮换，事件里注明
 * API Token 是独立凭据，不受影响。
 */
export function syncAdminPasswordFromEnv(db: Database.Database): Promise<EnvPasswordSyncResult> {
  const existing = envPasswordSyncs.get(db);
  if (existing) return existing;
  const pending = runEnvPasswordSync(db).catch((e: unknown) => {
    // 失败不记忆：下次调用（如下一次打开登录页）重试
    envPasswordSyncs.delete(db);
    throw e;
  });
  envPasswordSyncs.set(db, pending);
  return pending;
}

async function runEnvPasswordSync(db: Database.Database): Promise<EnvPasswordSyncResult> {
  const password = process.env.PANEL_ADMIN_PASSWORD;
  if (!password) return "skipped";

  const row = db
    .prepare("SELECT password_hash FROM admins WHERE id = (SELECT MIN(id) FROM admins)")
    .get() as { password_hash: string } | undefined;
  if (!row) {
    await createAdminIfEmpty(db, password);
    return "created";
  }
  if (await verifyPassword(password, row.password_hash)) return "unchanged";

  const hash = await hashPassword(password);
  db.transaction(() => {
    db.prepare("UPDATE admins SET password_hash = ? WHERE id = (SELECT MIN(id) FROM admins)").run(hash);
    db.prepare("DELETE FROM settings WHERE key = ?").run(SESSION_SECRET_KEY);
  })();
  recordEvent(
    db,
    "auth.password_sync",
    process.env.PANEL_SECRET
      ? "管理员密码已按部署配置更新（PANEL_SECRET 为外部固定值，旧登录会话未失效）"
      : "管理员密码已按部署配置更新，全部登录会话已失效",
  );
  return "updated";
}

/** 遍历 admins 表验证密码（当前单管理员，循环为将来多管理员留余地） */
export async function verifyAdminPassword(db: Database.Database, password: string): Promise<boolean> {
  const rows = db.prepare("SELECT password_hash FROM admins").all() as {
    password_hash: string;
  }[];
  for (const row of rows) {
    if (await verifyPassword(password, row.password_hash)) return true;
  }
  return false;
}
