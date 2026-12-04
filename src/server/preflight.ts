import { visibleDevices } from "@/lib/gpu-visibility";
import { getMetricsCollector, getRunsRepo } from "./locators";
import { sumGpuTotals } from "./metrics/latest";
import { judgePreflight } from "./runs";

export function getModelPreflight(name: string, gpu: string) {
  const repo = getRunsRepo();
  // 只统计模型实际可见的卡，沿用历史净增显存的预警口径。
  const totals = sumGpuTotals(visibleDevices(getMetricsCollector().nvidiaDevices(), gpu));
  const freeMib = totals === null ? null : totals.memTotalMib - totals.memUsedMib;
  const peakNetMib = repo.peakNetMibFor(name);
  return {
    verdict: judgePreflight(freeMib, peakNetMib),
    freeMib, totalMib: totals?.memTotalMib ?? null, peakNetMib, runCount: repo.countRunsFor(name),
  };
}
