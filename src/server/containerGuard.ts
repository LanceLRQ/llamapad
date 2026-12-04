import type { DockerConfig } from "@/core/schemas";
import type { Scope } from "@/core/scopes";
import { findPrivilegedDockerChanges, validateModelVolumeHostPath } from "@/lib/container-guard";
import { getDiscoveredMounts } from "./mounts";
import { getModelsHost } from "./panelConfig";

export class ContainerConfigWriteError extends Error {
  constructor(readonly response: Response) {
    super("容器配置写入被拒绝");
  }
}

export function assertContainerConfigWrite(
  scopes: ReadonlySet<Scope>,
  prevDocker: Partial<DockerConfig> | undefined,
  nextDocker: Partial<DockerConfig> | undefined,
): void {
  const fields = findPrivilegedDockerChanges(prevDocker, nextDocker);
  if (fields.length > 0 && !scopes.has("container_admin")) {
    throw new ContainerConfigWriteError(
      Response.json({ error: "forbidden", requiredScope: "container_admin", fields }, { status: 403 }),
    );
  }

  // 存量配置的挂载值原样保留时，允许修改其他参数。
  const volume = nextDocker?.model_volume;
  if (volume !== undefined && fields.includes("model_volume")) {
    const roots = [getModelsHost(), ...getDiscoveredMounts().map(({ host }) => host)]
      .filter((root) => root.trim() !== "");
    const validation = validateModelVolumeHostPath(volume, roots, process.env.PANEL_ALLOW_ARBITRARY_MOUNTS === "true");
    if (!validation.ok) {
      throw new ContainerConfigWriteError(
        Response.json({ error: "invalid_model_volume", message: validation.message }, { status: 400 }),
      );
    }
  }
}
