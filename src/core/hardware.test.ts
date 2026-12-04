import { describe, expect, it } from "vitest";
import {
  computeHardwareFingerprint, parseMountFsType, parseNvidiaComputeAppsCsv, parseNvidiaDetailedCsv,
  parseNvidiaTopoMatrix, parseProcCpuinfo, parseProcMeminfo,
} from "./hardware";

describe("NVIDIA 硬件解析", () => {
  it("保留名称中的逗号并将不可用字段置空", () => {
    const gpu = parseNvidiaDetailedCsv([
      "bad row",
      "0, GPU-aaa, 00000000:41:00.0, 8.6, 1024, 24576, 77, N/A, 68, 258.3, 300, 350, 3, 4, 8, 16, 0x00000004, 550.90, NVIDIA, RTX 3090",
      "1, GPU-bbb, NVIDIA Vendor, Special, 00000000:81:00.0, 9.0, 0, 81920, 0, 0, [Not Supported], N/A, N/A, N/A, N/A, N/A, N/A, N/A, [N/A], 550.90",
    ].join("\n"));
    expect(gpu).toEqual([
      {
        index: 0, uuid: "GPU-aaa", name: "NVIDIA, RTX 3090", pciBusId: "00000000:41:00.0", computeCapability: "8.6",
        memUsedMib: 1024, memTotalMib: 24576, gpuUtilPercent: 77, memUtilPercent: null, tempC: 68,
        powerW: 258.3, powerLimitW: 300, powerMaxLimitW: 350, pcieGen: 3, pcieMaxGen: 4,
        pcieWidth: 8, pcieMaxWidth: 16, throttleReasons: "0x00000004", driverVersion: "550.90",
      },
      expect.objectContaining({
        index: 1, name: "NVIDIA Vendor, Special", pciBusId: "00000000:81:00.0",
        memUsedMib: 0, memTotalMib: 81920, tempC: null, powerW: null, throttleReasons: null,
      }),
    ]);
  });

  it("按 GPU 列解析拓扑，跳过网卡列并消除对称重复", () => {
    const topo = parseNvidiaTopoMatrix([
      "\tGPU0\tGPU2\tNIC0\tCPU Affinity\tNUMA Affinity\tGPU NUMA ID",
      "GPU0\tX\tNV4\tPIX\t0-15,32-47\t0\tN/A",
      "GPU2\tNV4\tX\tSYS\t16-31,48-63\t1\tN/A",
      "NIC0\tPIX\tSYS\tX",
      "Legend:",
    ].join("\n"));
    expect(topo).toEqual({
      links: [{ gpuA: 0, gpuB: 2, relation: "NV4" }],
      gpuNuma: { 0: 0, 2: 1 },
      hasNvlink: true,
    });
    expect(parseNvidiaTopoMatrix("GPU3 CPU Affinity NUMA Affinity\nGPU3 X N/A N/A")).toEqual({
      links: [], gpuNuma: { 3: null }, hasNvlink: false,
    });
  });

  it("解析进程名内的逗号并保留未知显存的进程", () => {
    expect(parseNvidiaComputeAppsCsv("GPU-abc, 42, /opt/a,b, 512\nGPU-def, 99, [Not Found], [N/A]\nno processes")).toEqual([
      { gpuUuid: "GPU-abc", pid: 42, processName: "/opt/a,b", usedGpuMemoryMib: 512 },
      { gpuUuid: "GPU-def", pid: 99, processName: "[Not Found]", usedGpuMemoryMib: null },
    ]);
  });
});

describe("宿主机硬件解析", () => {
  it("区分跨插槽的同号核心和 SMT 线程，并归一化指令集名称", () => {
    const text = [0, 1, 2, 3].map((thread) => [
      `processor : ${thread}`, "model name : Example CPU", "vendor_id : GenuineIntel",
      `physical id : ${thread % 2}`, "core id : 0", "flags : avx2 avx512f avx512vnni avx512_bf16 amx_tile aes",
    ].join("\n")).join("\n\n");
    expect(parseProcCpuinfo(text)).toEqual({
      modelName: "Example CPU", vendor: "GenuineIntel", sockets: 2, physicalCores: 2, logicalThreads: 4,
      flags: ["avx2", "avx512f", "avx512_vnni", "avx512_bf16", "amx_tile"],
    });
    expect(parseProcCpuinfo("processor: 0\nFeatures: asimd sve\nCPU implementer: 0x41\n\nHardware: ARM Test")).toMatchObject({
      modelName: "ARM Test", vendor: "0x41", logicalThreads: 1, flags: ["neon", "sve"],
    });
  });

  it("区分内存字节与大页数量，缺少 MemAvailable 时估算可用量", () => {
    const input = "MemTotal: 100 kB\nMemFree: 10 kB\nBuffers: 5 kB\nCached: 20 kB\nSwapTotal: 40 kB\nSwapFree: 30 kB\nHugePages_Total: 4\nHugePages_Free: 1\nHugepagesize: 2048 kB";
    expect(parseProcMeminfo(input + "\nMemAvailable: 25 kB")).toEqual({
      totalBytes: 102400, availableBytes: 25600, freeBytes: 10240, cachedBytes: 20480,
      swapTotalBytes: 40960, swapFreeBytes: 30720, hugePagesTotal: 4, hugePagesFree: 1, hugePageSizeBytes: 2097152,
    });
    expect(parseProcMeminfo(input).availableBytes).toBe(35840);
  });

  it("识别转义后的最长挂载点并遵守路径段边界", () => {
    const mounts = "/dev/root / ext4 rw 0 0\n/dev/sdb /models xfs rw 0 0\nnas:/a\\040b /models/a\\040b nfs rw 0 0";
    expect(parseMountFsType(mounts, "/models/a b/model.gguf")).toEqual({ fsType: "nfs", device: "nas:/a b" });
    expect(parseMountFsType(mounts, "/models-old/model.gguf")).toEqual({ fsType: "ext4", device: "/dev/root" });
    expect(parseMountFsType("", "/models")).toBeNull();
  });

  it("指纹只随 GPU 型号及数量、CPU 型号或内存总量变化", () => {
    const gpus = [{ name: "RTX 3090", memUsedMib: 1 }, { name: "RTX A6000", memUsedMib: 40 }];
    const profile = { gpus, cpu: { modelName: "Example CPU" }, memory: { totalBytes: 4096 } };
    const fingerprint = computeHardwareFingerprint(profile);
    expect(fingerprint).toMatch(/^[a-f0-9]{16}$/);
    expect(computeHardwareFingerprint({
      ...profile, gpus: [{ ...gpus[1], memUsedMib: 999 }, gpus[0]],
    })).toBe(fingerprint);
    expect(computeHardwareFingerprint({ ...profile, gpus: [gpus[0]] })).not.toBe(fingerprint);
  });
});
