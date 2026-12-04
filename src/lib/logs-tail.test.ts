import { describe, expect, it } from "vitest";
import { parseLogsTailQuery } from "./logs-tail";

describe("parseLogsTailQuery", () => {
  it("默认取 200 行，去除模型名两端空白", () => {
    expect(parseLogsTailQuery(new URLSearchParams())).toEqual({ model: null, tail: 200, matches: null });
    expect(parseLogsTailQuery(new URLSearchParams({ model: " demo ", tail: "2000" })))
      .toEqual({ model: "demo", tail: 2000, matches: null });
  });

  it.each(["", "0", "2001", "-1", "1.5", "NaN"])("拒绝非法 tail %j", (tail) => {
    expect(parseLogsTailQuery(new URLSearchParams({ tail }))).toHaveProperty("error", "invalid_tail");
  });

  it("普通子串忽略大小写", () => {
    const query = parseLogsTailQuery(new URLSearchParams({ filter: "warning" }));
    if ("error" in query) throw new Error(query.error);
    expect(query.matches?.("LOG WARNING: file")).toBe(true);
    expect(query.matches?.("INFO: file")).toBe(false);
  });

  it("支持 /pattern/ 并拒绝非法正则", () => {
    const query = parseLogsTailQuery(new URLSearchParams({ filter: "/ERR[0-9]+/" }));
    if ("error" in query) throw new Error(query.error);
    expect(query.matches?.("batch ERR123")).toBe(true);
    expect(query.matches?.("batch ERRxyz")).toBe(false);
    expect(parseLogsTailQuery(new URLSearchParams({ filter: "/[/" }))).toHaveProperty("error", "invalid_filter");
  });
});
