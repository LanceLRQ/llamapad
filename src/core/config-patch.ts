import { EXTRA_PARAMS } from "./extra-params";

const extraKeys = new Set(EXTRA_PARAMS.map(({ key }) => key));

/** Patch declared fields and one known map. Null removes an override so it inherits again. */
export function mergeConfigPatch<T extends object>(
  current: T | undefined,
  patch: Record<string, unknown> | undefined,
  shape: Record<string, unknown>,
  nested?: "extra" | "effort_aliases",
): Record<string, unknown> | undefined {
  const result: Record<string, unknown> = { ...current };
  if (!patch) return current === undefined ? undefined : result;
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.hasOwn(shape, key)) throw new Error(`未知配置字段: ${key}`);
    if (value === null) {
      delete result[key];
    } else if (key === nested && typeof value === "object" && !Array.isArray(value)) {
      const entries = new Map(Object.entries(result[key] ?? {}));
      for (const [field, item] of Object.entries(value)) {
        if (nested === "extra" && !extraKeys.has(field)) throw new Error(`未知 llama-server 参数: ${field}`);
        if (item === null) entries.delete(field);
        else entries.set(field, item);
      }
      if (entries.size === 0) delete result[key];
      else result[key] = Object.fromEntries(entries);
    } else {
      result[key] = value;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}
