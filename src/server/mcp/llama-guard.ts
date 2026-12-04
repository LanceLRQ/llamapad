import { isDeepStrictEqual } from "node:util";
import { EXTRA_PARAMS } from "@/core/extra-params";
import type { ServerConfig } from "@/core/schemas";
import type { Scope } from "@/core/scopes";
import { ContainerConfigWriteError } from "@/server/containerGuard";

// These argv flags can start tools, connect to other services or expose/write arbitrary paths.
const PRIVILEGED_LLAMA_OPTIONS = [
  "tools", "tools_runtime", "agent", "ui_mcp_proxy", "mcp_servers_config", "video_ffmpeg_dir",
  "connect", "rpc", "model_url", "mmproj_url", "docker_repo", "hf_repo", "hf_file", "spec_draft_hf",
  "path", "media_path", "models_dir", "models_preset", "slot_save_path", "log_file", "log_prompts_dir",
  ...EXTRA_PARAMS.filter(({ sensitive }) => sensitive).map(({ key }) => key),
];

export function assertLlamaConfigWrite(
  scopes: ReadonlySet<Scope>,
  before: Partial<ServerConfig> | undefined,
  after: Partial<ServerConfig> | undefined,
): void {
  if (scopes.has("container_admin")) return;
  const fields = PRIVILEGED_LLAMA_OPTIONS
    .filter((key) => !isDeepStrictEqual(before?.extra?.[key], after?.extra?.[key]))
    .map((key) => `server.extra.${key}`);
  if (fields.length > 0) {
    throw new ContainerConfigWriteError(Response.json({
      error: "forbidden", requiredScope: "container_admin", fields,
    }, { status: 403 }));
  }
}
