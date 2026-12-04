import { describe, expect, it } from "vitest";
import { findPrivilegedDockerChanges, validateModelVolumeHostPath } from "./container-guard";

describe("findPrivilegedDockerChanges", () => {
  it("忽略 GPU、端口和等价的新数组", () => {
    expect(findPrivilegedDockerChanges(
      { gpu: "all", host_port: 18080, image: "llama:cuda", env: ["X=1"], extra_args: ["--verbose"] },
      { gpu: "none", host_port: 18081, image: "llama:cuda", env: ["X=1"], extra_args: ["--verbose"] },
    )).toEqual([]);
    expect(findPrivilegedDockerChanges(undefined, { gpu: "none" })).toEqual([]);
  });

  it("识别特权字段的新增、删除和数组顺序变化", () => {
    expect(findPrivilegedDockerChanges(
      { image: "llama:cuda", extra_args: ["--a", "--b"], env: ["X=1"] },
      { image: "llama:cpu", model_volume: "/srv/models:/models", entrypoint: ["llama-server"], args_override: [], extra_args: ["--b", "--a"] },
    )).toEqual(["image", "model_volume", "entrypoint", "args_override", "extra_args", "env"]);
  });
});

describe("validateModelVolumeHostPath", () => {
  const roots = ["/srv/models/", "/mnt/imports"];

  it.each(["/srv/models:/models", "/srv//models/./nested:/models", "/mnt/imports/old:/models"])(
    "允许根目录及其子目录 %s",
    (volume) => expect(validateModelVolumeHostPath(volume, roots, false).ok).toBe(true),
  );

  it.each(["/srv/models-other:/models", "/elsewhere:/models", "./models:/models", "/srv/models/../models:/models", "/srv/models:/models:ro", ":/models"])(
    "拒绝越界或格式错误的挂载 %s",
    (volume) => expect(validateModelVolumeHostPath(volume, roots, false).ok).toBe(false),
  );

  it("没有已知根时放开前缀限制，仍校验宿主机路径", () => {
    expect(validateModelVolumeHostPath("./models:/models", [], false).ok).toBe(true);
    expect(validateModelVolumeHostPath("/some/path:/models", [], false).ok).toBe(true);
    expect(validateModelVolumeHostPath("/srv/models/../elsewhere:/models", [], false).ok).toBe(false);
  });

  it("显式允许任意挂载时可使用根目录之外的路径", () => {
    expect(validateModelVolumeHostPath("/some/path:/models", roots, true).ok).toBe(true);
  });
});
