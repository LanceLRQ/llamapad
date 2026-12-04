import { ResourceTemplate, type McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type Database from "better-sqlite3";
import { EXTRA_PARAMS, LLAMA_OPTIONS_SOURCE } from "@/core/extra-params";
import { PARAM_PRESET_IDS, builtinPresetServer } from "@/lib/param-presets";
import { getHardwareProbe } from "@/server/locators";
import { listPresets } from "@/server/repo/presets";
import { mcpJson, type McpContext } from "./context";
import { getDoctorReport } from "./doctor";
import { inspectModel } from "./model-inspect";
import { getMetricsSnapshot, getRuntimeView } from "./tools/observe";

export function getPresets(db: Database.Database) {
  return {
    builtin: PARAM_PRESET_IDS.map((id) => ({ id, name: id, server: builtinPresetServer(id) })),
    custom: listPresets(db),
  };
}

export function registerResources(server: McpServer, { db, principal }: McpContext): void {
  if (!principal.scopes.has("read")) return;
  const mimeType = "application/json";
  function assertRead() {
    if (!principal.scopes.has("read")) throw new McpError(ErrorCode.InvalidRequest, "Required scope: read");
  }
  function contents(uri: URL, data: unknown) {
    return { contents: [{ uri: uri.href, mimeType, text: mcpJson(data) }] };
  }
  function register(name: string, uri: string, description: string, read: () => unknown) {
    server.registerResource(name, uri, { description, mimeType }, async (url) => {
      assertRead();
      return contents(url, await read());
    });
  }

  register("hardware", "llamapad://system/hardware", "Full hardware profile and GPU topology.", () => getHardwareProbe().getProfile());
  register("overview", "llamapad://system/overview", "Running models, relay default, Doctor and current metrics.", async () => {
    const [runtime, doctor] = await Promise.all([getRuntimeView(db), getDoctorReport()]);
    return { ...runtime, doctor, metrics: getMetricsSnapshot() };
  });
  register("llama-options", "llamapad://catalog/llama-options", "Compact llama-server extra option catalog grouped by topic.", () => ({
    commit: LLAMA_OPTIONS_SOURCE.commit,
    total: EXTRA_PARAMS.length,
    groups: Object.groupBy(EXTRA_PARAMS.map(({ group, key, flag, kind, signature }) => ({ group, key, flag, kind, signature })),
      (option) => option.group),
  }));
  register("presets", "llamapad://presets", "Built-in and custom parameter presets.", () => getPresets(db));
  server.registerResource("model", new ResourceTemplate("llamapad://models/{name}", { list: undefined }), {
    mimeType, description: "Full inspection of a configured model, including effective parameters and recent tuning runs.",
  }, async (url, { name }) => {
    assertRead();
    const model = typeof name === "string" ? await inspectModel(db, name) : null;
    if (!model) throw new McpError(ErrorCode.InvalidParams, "Model not found");
    return contents(url, model);
  });
}
