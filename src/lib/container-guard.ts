import { posix } from "node:path";
import type { DockerConfig } from "@/core/schemas";

export const PRIVILEGED_DOCKER_FIELDS = ["image", "model_volume", "entrypoint", "args_override", "extra_args", "env"] as const;

export function findPrivilegedDockerChanges(
  prevDocker: Partial<DockerConfig> | undefined,
  nextDocker: Partial<DockerConfig> | undefined,
): (typeof PRIVILEGED_DOCKER_FIELDS)[number][] {
  return PRIVILEGED_DOCKER_FIELDS.filter(
    (field) => JSON.stringify(prevDocker?.[field]) !== JSON.stringify(nextDocker?.[field]),
  );
}

export function validateModelVolumeHostPath(
  volume: string,
  allowedHostRoots: readonly string[],
  allowArbitrary: boolean,
): { ok: true } | { ok: false; message: string } {
  if (allowArbitrary) return { ok: true };

  const [host, container, ...extra] = volume.split(":");
  if (!host || !container || extra.length > 0 || /[\s\0]/.test(volume)) {
    return { ok: false, message: "model_volume 必须形如 /host:/container" };
  }
  if (host.split("/").includes("..")) {
    return { ok: false, message: "model_volume 宿主机路径不能包含 .." };
  }
  if (allowedHostRoots.length === 0) return { ok: true };

  const normalized = posix.normalize(host);
  const allowed = posix.isAbsolute(normalized) && allowedHostRoots.some((root) => {
    const relative = posix.relative(root, normalized);
    return relative !== ".." && !relative.startsWith("../") && !posix.isAbsolute(relative);
  });
  return allowed
    ? { ok: true }
    : { ok: false, message: "model_volume 宿主机路径必须位于 models 根目录或已发现的导入挂载内" };
}
