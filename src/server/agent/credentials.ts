import { randomBytes, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { hashToken } from "@/server/auth";
import { recordEvent } from "@/server/events";

export const PAIR_TOKEN_PATTERN = /^lpp_[a-zA-Z0-9_-]{43}$/;

export function issueAgentPairToken(db: Database.Database, note: string | null, now = Date.now()) {
  const pairToken = `lpp_${randomBytes(32).toString("base64url")}`;
  const expiresAt = now + 300_000;
  db.prepare("INSERT INTO agent_pair_tokens(token_hash, note, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .run(hashToken(pairToken), note, expiresAt, now);
  return { pairToken, expiresAt };
}

export function registerAgent(db: Database.Database, pairToken: string, name: string, now = Date.now()) {
  return db.transaction(() => {
    const claimed = db.prepare(`UPDATE agent_pair_tokens SET used_at = ?
      WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?`).run(now, hashToken(pairToken), now);
    if (!claimed.changes) return null;
    const agentId = randomUUID();
    const token = `agt_${randomBytes(32).toString("base64url")}`;
    db.prepare("INSERT INTO host_agents(id, name, token_hash, token_tail, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(agentId, name, hashToken(token), token.slice(-4), now);
    recordEvent(db, "agent.paired", JSON.stringify({ agentId }));
    return { agentId, token };
  }).immediate();
}

export function authenticateAgent(req: Request, db: Database.Database): string | null {
  const match = /^Bearer\s+(agt_[a-zA-Z0-9_-]{43})$/i.exec(req.headers.get("authorization") ?? "");
  if (!match) return null;
  const agent = db.prepare("SELECT id FROM host_agents WHERE token_hash = ?").get(hashToken(match[1])) as { id: string } | undefined;
  return agent?.id ?? null;
}
