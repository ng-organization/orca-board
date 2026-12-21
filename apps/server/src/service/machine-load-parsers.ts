import type { MachineMemoryPressure } from "@orca-board/contract";

export interface MachineLoadProbeMetrics {
  readonly loadAvg1m: number | null;
  readonly cpuCores: number | null;
  readonly loadPerCore: number | null;
  readonly availableMemoryPct: number | null;
  readonly memoryPressure: MachineMemoryPressure;
}

export function parseStrictNonNegativeFloat(raw: string): number | null {
  if (!/^[0-9]+(?:\.[0-9]+)?$/u.test(raw)) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function parseStrictPositiveInt(raw: string): number | null {
  if (!/^[1-9][0-9]*$/u.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function mapMacOsPressureLevel(raw: string): MachineMemoryPressure {
  switch (raw.trim()) {
    case "1":
      return "normal";
    case "2":
      return "warn";
    case "4":
      return "critical";
    default:
      return "unknown";
  }
}

function parseMacOsLoadAvg1m(raw: string): number | null {
  const match =
    /^\{\s*([0-9]+(?:\.[0-9]+)?)\s+[0-9]+(?:\.[0-9]+)?\s+[0-9]+(?:\.[0-9]+)?\s*\}$/u.exec(
      raw.trim(),
    );
  const captured = match?.[1];
  return captured === undefined ? null : parseStrictNonNegativeFloat(captured);
}

export function parseMacOsLoadProbeOutput(
  stdout: string,
): MachineLoadProbeMetrics {
  const lines = stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const [loadLine, cpuLine, memLevelLine, pressureLine] = lines;
  if (
    loadLine === undefined ||
    cpuLine === undefined ||
    memLevelLine === undefined ||
    pressureLine === undefined
  ) {
    throw new Error("Incomplete macOS load probe output");
  }
  const loadAvg1m = parseMacOsLoadAvg1m(loadLine);
  const cpuCores = parseStrictPositiveInt(cpuLine);
  const availableMemoryPct = parseStrictNonNegativeFloat(memLevelLine);
  if (
    loadAvg1m === null ||
    cpuCores === null ||
    availableMemoryPct === null ||
    availableMemoryPct > 100
  ) {
    throw new Error("Malformed macOS load probe output");
  }
  return {
    loadAvg1m,
    cpuCores,
    loadPerCore: loadAvg1m / cpuCores,
    availableMemoryPct,
    memoryPressure: mapMacOsPressureLevel(pressureLine),
  };
}

export function parseMemInfoAvailablePct(
  lines: readonly string[],
): number | null {
  let memTotalKb: number | null = null;
  let memAvailableKb: number | null = null;
  for (const line of lines) {
    const match = /^(MemTotal|MemAvailable):\s+([0-9]+)\s+kB$/u.exec(line);
    if (match === null) continue;
    const value = Number(match[2]);
    if (!Number.isFinite(value)) continue;
    if (match[1] === "MemTotal") {
      memTotalKb = value;
    } else {
      memAvailableKb = value;
    }
  }
  if (memTotalKb === null || memTotalKb <= 0 || memAvailableKb === null) {
    return null;
  }
  return Math.min(100, Math.max(0, (memAvailableKb / memTotalKb) * 100));
}

export function parseLinuxPsiMemoryPressure(
  lines: readonly string[],
  fallbackPressure: MachineMemoryPressure = "unknown",
): MachineMemoryPressure {
  let someAvg10: number | null = null;
  let fullAvg10: number | null = null;
  for (const line of lines) {
    const someMatch = /^some\s+.*\bavg10=([0-9]+(?:\.[0-9]+)?)\b/u.exec(line);
    if (someMatch?.[1] !== undefined) {
      someAvg10 = parseStrictNonNegativeFloat(someMatch[1]);
      continue;
    }
    const fullMatch = /^full\s+.*\bavg10=([0-9]+(?:\.[0-9]+)?)\b/u.exec(line);
    if (fullMatch?.[1] !== undefined) {
      fullAvg10 = parseStrictNonNegativeFloat(fullMatch[1]);
    }
  }
  if (someAvg10 === null && fullAvg10 === null) {
    return fallbackPressure;
  }
  if (
    (someAvg10 !== null && someAvg10 >= 50) ||
    (fullAvg10 !== null && fullAvg10 >= 10)
  ) {
    return "critical";
  }
  if (someAvg10 !== null && someAvg10 >= 20) {
    return "warn";
  }
  return "normal";
}

export function parseLinuxLoadProbeOutput(
  stdout: string,
): MachineLoadProbeMetrics {
  const lines = stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const [loadLine, cpuLine, ...restLines] = lines;
  if (loadLine === undefined || cpuLine === undefined) {
    throw new Error("Incomplete Linux load probe output");
  }
  const firstCol = loadLine.split(/\s+/u)[0];
  const loadAvg1m =
    firstCol === undefined ? null : parseStrictNonNegativeFloat(firstCol);
  const cpuCores = parseStrictPositiveInt(cpuLine);
  const availableMemoryPct = parseMemInfoAvailablePct(restLines);
  if (loadAvg1m === null || cpuCores === null || availableMemoryPct === null) {
    throw new Error("Malformed Linux load probe output");
  }
  return {
    loadAvg1m,
    cpuCores,
    loadPerCore: loadAvg1m / cpuCores,
    availableMemoryPct,
    memoryPressure: parseLinuxPsiMemoryPressure(restLines, "normal"),
  };
}

export function parseCombinedRemoteLoadOutput(
  stdout: string,
): MachineLoadProbeMetrics {
  const newlineIndex = stdout.indexOf("\n");
  if (newlineIndex < 0) {
    throw new Error("Missing platform header");
  }
  const platform = stdout.slice(0, newlineIndex).trim();
  const body = stdout.slice(newlineIndex + 1);
  if (platform === "Darwin") {
    return parseMacOsLoadProbeOutput(body);
  }
  if (platform === "Linux") {
    return parseLinuxLoadProbeOutput(body);
  }
  throw new Error("Unsupported remote platform");
}
