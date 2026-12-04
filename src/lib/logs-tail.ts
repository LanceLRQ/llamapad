export const MAX_LOG_TAIL_LINES = 2_000;

export interface LogsTailQuery {
  model: string | null;
  tail: number;
  matches: ((line: string) => boolean) | null;
}

export function parseLogsTailQuery(
  params: URLSearchParams,
): LogsTailQuery | { error: "invalid_tail" | "invalid_filter"; message: string } {
  const model = params.get("model")?.trim() || null;
  const rawTail = params.get("tail") ?? "200";
  const tail = Number(rawTail);
  if (!/^\d+$/.test(rawTail) || tail < 1 || tail > MAX_LOG_TAIL_LINES) {
    return { error: "invalid_tail", message: `tail 必须是 1～${MAX_LOG_TAIL_LINES} 的整数` };
  }

  const filter = params.get("filter");
  if (!filter) return { model, tail, matches: null };
  if (filter.length >= 2 && filter.startsWith("/") && filter.endsWith("/")) {
    try {
      const pattern = new RegExp(filter.slice(1, -1));
      return { model, tail, matches: (line) => pattern.test(line) };
    } catch {
      return { error: "invalid_filter", message: "filter 包含无效的正则表达式" };
    }
  }
  const needle = filter.toLowerCase();
  return { model, tail, matches: (line) => line.toLowerCase().includes(needle) };
}
