import { readFile } from "node:fs/promises";
import { join } from "node:path";

async function readKernelFile(path: string): Promise<string | undefined> {
  return readFile(path, "utf8").catch(() => undefined);
}

function counters(source: string | undefined, keys: readonly string[]): Record<string, number> | undefined {
  if (!source) return undefined;
  const entries = source.trim().split("\n").map((line) => line.split(/[:\s]+/));
  return Object.fromEntries(entries
    .filter(([key, value]) => keys.includes(key) && /^[0-9]+$/.test(value ?? ""))
    .map(([key, value]) => [key, Number(value)]));
}

async function cgroupCounters(processPath: string) {
  const group = (await readKernelFile(join(processPath, "cgroup")))?.match(/^0::(\/[^\n]*)$/m)?.[1];
  if (!group || group.split("/").includes("..")) return undefined;
  const path = join("/sys/fs/cgroup", group);
  const [cpu, memory] = await Promise.all([
    readKernelFile(join(path, "cpu.stat")),
    readKernelFile(join(path, "memory.events")),
  ]);
  if (!cpu && !memory) return undefined;
  return {
    cpu: counters(cpu, ["usage_usec", "nr_periods", "nr_throttled", "throttled_usec"]),
    memory: counters(memory, ["high", "max", "oom", "oom_kill"]),
  };
}

export async function probeRuntimeProcess(pid: number | undefined) {
  if (process.platform !== "linux" || pid === undefined) return undefined;
  const sampledAtMs = Date.now();
  const processPath = join("/proc", String(pid));
  const threadPath = join(processPath, "task", String(pid));
  const [stat, scheduler, waitChannel, status, cgroup] = await Promise.all([
    readKernelFile(join(threadPath, "stat")),
    readKernelFile(join(threadPath, "schedstat")),
    readKernelFile(join(threadPath, "wchan")),
    readKernelFile(join(threadPath, "status")),
    cgroupCounters(processPath),
  ]);
  if (!stat) return undefined;
  const fields = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
  const [runtimeNs, runqueueWaitNs, timeslices] = scheduler?.trim().split(/\s+/).map(Number) ?? [];
  const switches = counters(status, ["voluntary_ctxt_switches", "nonvoluntary_ctxt_switches"]);
  return {
    sampledAtMs,
    thread: {
      state: fields[0], userTicks: Number(fields[11]), systemTicks: Number(fields[12]),
      runtimeNs, runqueueWaitNs, timeslices, waitChannel: waitChannel?.trim(), ...switches,
    },
    cgroup,
  };
}
