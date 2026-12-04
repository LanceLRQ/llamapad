import { z } from "zod";

export const ALL_SCOPES = ["read", "tune", "ops", "files_write", "container_admin", "shell"] as const;
export type Scope = (typeof ALL_SCOPES)[number];

export const LEGACY_TOKEN_SCOPES: readonly Scope[] = ["read", "tune", "ops", "files_write", "container_admin"];

export const SCOPE_PRESETS = {
  readonly: ["read"],
  ai_tuner: ["read", "tune"],
  full_ops: ["read", "tune", "ops"],
  admin: LEGACY_TOKEN_SCOPES,
} as const satisfies Record<string, readonly Scope[]>;

export const scopesSchema = z.array(z.enum(ALL_SCOPES)).min(1)
  .transform((scopes) => [...new Set(scopes)]);

export function expandScopes(scopes: Iterable<Scope>): ReadonlySet<Scope> {
  const expanded = new Set(scopes);
  if (expanded.size > 0) expanded.add("read");
  if (expanded.has("ops")) expanded.add("tune");
  return expanded;
}

export function hasScope(scopes: Iterable<Scope>, required: Scope): boolean {
  return expandScopes(scopes).has(required);
}

/** SQL NULL 是历史 Token。其他无效值按空权限处理。 */
export function parseStoredScopes(raw: string | null): Scope[] {
  if (raw === null) return [...LEGACY_TOKEN_SCOPES];
  try {
    return scopesSchema.safeParse(JSON.parse(raw)).data ?? [];
  } catch {
    return [];
  }
}
