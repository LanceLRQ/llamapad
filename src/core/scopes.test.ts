import { describe, expect, it } from "vitest";
import { ALL_SCOPES, expandScopes, hasScope, LEGACY_TOKEN_SCOPES, parseStoredScopes, scopesSchema, SCOPE_PRESETS } from "./scopes";

describe("API Token scopes", () => {
  it.each([
    ["read", ["read"]],
    ["tune", ["tune", "read"]],
    ["ops", ["ops", "tune", "read"]],
    ["files_write", ["files_write", "read"]],
    ["container_admin", ["container_admin", "read"]],
    ["shell", ["shell", "read"]],
  ] as const)("正确展开 %s 的权限", (scope, expected) => {
    expect(expandScopes([scope])).toEqual(new Set(expected));
    expect(hasScope([scope], "read")).toBe(true);
  });

  it("校验并去重作用域，只接受非空的合法数组", () => {
    expect(scopesSchema.parse(["read", "ops", "read"])).toEqual(["read", "ops"]);
    expect(scopesSchema.safeParse([]).success).toBe(false);
    expect(scopesSchema.safeParse(["read", "unknown"]).success).toBe(false);
    expect(scopesSchema.safeParse("read").success).toBe(false);
  });

  it("只有 SQL NULL 回退到兼容权限，损坏的值不授予权限", () => {
    expect(parseStoredScopes(null)).toEqual(LEGACY_TOKEN_SCOPES);
    expect(parseStoredScopes(null)).not.toContain("shell");
    expect(parseStoredScopes('["tune","tune"]')).toEqual(["tune"]);
    for (const invalid of ["", "null", "[]", '["shell","unknown"]']) {
      expect(parseStoredScopes(invalid)).toEqual([]);
    }
  });

  it("四个预设逐级增加权限，并将 shell 留给显式授权", () => {
    expect(SCOPE_PRESETS).toEqual({
      readonly: ["read"],
      ai_tuner: ["read", "tune"],
      full_ops: ["read", "tune", "ops"],
      admin: ["read", "tune", "ops", "files_write", "container_admin"],
    });
    expect(expandScopes(ALL_SCOPES).size).toBe(6);
    expect(hasScope(SCOPE_PRESETS.admin, "shell")).toBe(false);
  });
});
