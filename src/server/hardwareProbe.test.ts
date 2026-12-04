import { describe, expect, it, vi } from "vitest";
import { createHardwareProbe } from "./hardwareProbe";

const mib = 1024 ** 2;

describe("硬件探针", () => {
  it("缓存静态画像十分钟，并每次读取动态数据", async () => {
    let now = 0;
    let available = 100;
    let gpuUsed = 1024;
    const readFile = vi.fn(async (path: string) => {
      if (path === "/host/proc/cpuinfo") return "processor: 0\nmodel name: Test CPU";
      if (path === "/host/proc/meminfo") return `MemTotal: 2000 kB\nMemAvailable: ${available} kB`;
      if (path === "/host/proc/1/mounts") return "/dev/sda /host/models xfs rw 0 0";
      throw new Error("missing");
    });
    const execFile = vi.fn(async (_command: string, args: string[]) => {
      if (args[0] === "topo") return "GPU0 CPU Affinity NUMA Affinity\nGPU0 X 0-7 0";
      if (args[0]?.startsWith("--query-compute-apps")) return "GPU-test, 12, test, 16";
      if (args[0]?.includes("memory.used")) return `0, ${gpuUsed}, 50, N/A, 62, 200, 300, 3, 16, 0x0`;
      return "0, GPU-test, 00000000:41:00.0, 8.6, 24576, 350, 4, 16, 550.90, Test GPU";
    });
    const dockerInfo = vi.fn(async () => ({ serverVersion: "28.1" }));
    const probe = createHardwareProbe({
      modelsPath: "/models", hostModelsPath: "/host/models",
      execFile, readFile, statfs: async () => ({ bsize: mib, blocks: 50, bfree: 12, bavail: 10 }),
      dockerInfo, now: () => now,
    });
    const first = await probe.getProfile();
    expect(first).toMatchObject({
      cpu: { modelName: "Test CPU", source: "host_proc" },
      memory: { availableBytes: 102400, source: "host_proc" },
      gpus: [{ name: "Test GPU", memUsedMib: 1024, memTotalMib: 24576, tempC: 62 }],
      computeApps: [{ pid: 12, gpuUuid: "GPU-test" }],
      disk: { path: "/models", device: "/dev/sda", fsType: "xfs", availableBytes: 10 * mib, freeBytes: 12 * mib },
      topology: { gpuNuma: { 0: 0 } },
      docker: { serverVersion: "28.1" },
    });

    now = 9 * 60_000;
    available = 80;
    gpuUsed = 2048;
    const second = await probe.getProfile();
    expect(second.memory.availableBytes).toBe(81920);
    expect(second.gpus[0]?.memUsedMib).toBe(2048);
    expect(second.fingerprint).toBe(first.fingerprint);
    expect(dockerInfo).toHaveBeenCalledTimes(1);
    expect(readFile.mock.calls.filter(([path]) => path.endsWith("cpuinfo"))).toHaveLength(1);
    expect(execFile.mock.calls.filter(([, args]) => args[0] === "topo")).toHaveLength(1);

    await probe.getProfile({ refresh: true });
    expect(dockerInfo).toHaveBeenCalledTimes(2);
    now += 10 * 60_000;
    await probe.getProfile();
    expect(dockerInfo).toHaveBeenCalledTimes(3);
  });

  it("宿主机 /proc 不可读时回落本地 /proc，缺少本地 /proc 时使用 OS 数据", async () => {
    const readFile = vi.fn(async (path: string) => {
      if (path === "/proc/cpuinfo") return "processor: 0\nmodel name: Test CPU";
      throw new Error("missing");
    });
    const unavailable = async () => { throw new Error("unavailable"); };
    const options = {
      modelsPath: "/models", execFile: unavailable, statfs: unavailable, dockerInfo: unavailable,
      osCpus: () => [{ model: "Apple M4" }, { model: "Apple M4" }],
      osTotalmem: () => 16 * 1024 * mib, osFreemem: () => 2 * 1024 * mib,
    };
    expect(await createHardwareProbe({ ...options, readFile }).getProfile()).toMatchObject({
      cpu: { modelName: "Test CPU", source: "proc" },
      memory: { source: "os_fallback", totalBytes: 16 * 1024 * mib, freeBytes: 2 * 1024 * mib },
      gpus: [], computeApps: [], docker: null, disk: { freeBytes: null },
    });
    const fallback = await createHardwareProbe({ ...options, readFile: unavailable }).getProfile();
    expect(fallback.cpu).toMatchObject({ source: "os_fallback", modelName: "Apple M4", logicalThreads: 2 });
  });

  it("把 Agent NUMA、PCIe 和磁盘信息即时融合到画像", async () => {
    const unavailable = async () => { throw new Error("unavailable"); };
    const probe = createHardwareProbe({
      modelsPath: "/models", readFile: unavailable, statfs: unavailable, dockerInfo: unavailable,
      osCpus: () => [], osTotalmem: () => 0, osFreemem: () => 0,
      execFile: async (_command, args) =>
        args[0]?.includes("compute_cap") ? "0, GPU-test, N/A, N/A, 4096, N/A, N/A, N/A, 550.90, Test GPU" : "",
    });
    expect((await probe.getProfile()).gpus[0]?.pcieMaxWidth).toBeNull();
    probe.setHostAgentHardwareOverlay({
      gpuNuma: { 0: 1 }, gpuPcie: { 0: { pcieMaxWidth: 16 } },
      numaNodes: [{ id: 1, cpus: [0, 1] }],
      blockDevices: [{ name: "nvme0n1", sizeBytes: 1024, mountpoints: ["/models"] }],
    });
    expect(await probe.getProfile()).toMatchObject({
      gpus: [{ pcieMaxWidth: 16 }], topology: { gpuNuma: { 0: 1 } },
      numaNodes: [{ id: 1, cpus: [0, 1] }], blockDevices: [{ name: "nvme0n1" }],
    });
    probe.setHostAgentHardwareOverlay(null);
    expect((await probe.getProfile()).gpus[0]?.pcieMaxWidth).toBeNull();
  });
});
