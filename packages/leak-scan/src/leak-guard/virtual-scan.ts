import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { decodeBytesToScanLines } from "../shared/binary-text.ts";
import { hasExecutableCommand } from "./private-config-probe.ts";
import { spawnGitleaksProcess, type GitleaksSpawnParams } from "./gitleaks-runner.ts";
import { buildScanPayload } from "./payload.ts";
import {
  formatPathToken,
  type GitleaksScanOutcome,
  type LeakCategory,
  type LeakFinding,
  type LeakScanResult,
  type ScanSourceLine,
  type ScanVirtualFile,
} from "../shared/types.ts";
import {
  collectBatchResults,
  finalizeRedactedFindings,
  groupMaterializedFiles,
  partitionIntoBatches,
  type MappedFileMeta,
  type MaterializedFile,
} from "./virtual-scan-batches.ts";

export interface GitleaksRuleTiming {
  readonly mode: "default" | "private";
  readonly durationMs: number;
}

export interface ScanContentItem {
  readonly locationPrefix: string;
  readonly safeLocationPrefix?: string;
  readonly relPath?: string;
  readonly text?: string;
  readonly bytes?: Uint8Array;
  readonly lines?: readonly ScanSourceLine[];
}

async function runTimedGitleaks(
  spawnParams: GitleaksSpawnParams,
  onRuleTiming?: (timing: GitleaksRuleTiming) => void,
): Promise<GitleaksScanOutcome> {
  const startMs = performance.now();
  try {
    return await spawnGitleaksProcess(spawnParams);
  } finally {
    onRuleTiming?.({
      mode: spawnParams.mode,
      durationMs: performance.now() - startMs,
    });
  }
}

async function scanSingleBatch(params: {
  readonly batchDir: string;
  readonly items: readonly MaterializedFile[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly gitleaksBin: string;
  readonly defaultConfigPath?: string;
  readonly privateConfigPath?: string;
  readonly timeoutMs?: number;
  readonly onRuleTiming?: (timing: GitleaksRuleTiming) => void;
  readonly findings: LeakFinding[];
}): Promise<LeakScanResult | null> {
  await mkdir(params.batchDir, { recursive: true, mode: 0o700 });
  const fileMap = new Map<string, MappedFileMeta>();

  for (const item of params.items) {
    const targetPath = resolve(params.batchDir, item.safeRel);
    if (!targetPath.startsWith(`${params.batchDir}${sep}`)) {
      return { kind: "error", message: `invalid virtual scan path: ${item.safeRel}` };
    }
    const payload = buildScanPayload(item.lines);
    await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
    await writeFile(targetPath, payload.buffer, { mode: 0o600 });
    fileMap.set(item.safeRel, {
      safePathLocation: item.safePathLocation,
      locateMeta: payload.locateMeta,
    });
  }

  const common = {
    subcommand: "dir" as const,
    targetDir: params.batchDir,
    env: params.env,
    gitleaksBin: params.gitleaksBin,
    ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
  };
  const tasks: Array<
    Promise<{ readonly category: LeakCategory; readonly outcome: GitleaksScanOutcome }>
  > = [
    runTimedGitleaks(
      {
        ...common,
        mode: "default",
        ...(params.defaultConfigPath !== undefined ? { configPath: params.defaultConfigPath } : {}),
      },
      params.onRuleTiming,
    ).then((outcome) => ({ category: "secret" as const, outcome })),
  ];
  if (params.privateConfigPath !== undefined) {
    tasks.push(
      runTimedGitleaks(
        {
          ...common,
          mode: "private",
          configPath: params.privateConfigPath,
        },
        params.onRuleTiming,
      ).then((outcome) => ({ category: "private_word" as const, outcome })),
    );
  }
  return collectBatchResults(await Promise.all(tasks), fileMap, params.findings);
}

async function probeEmptyScanDir(params: {
  readonly scanRoot: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly gitleaksBin: string;
  readonly defaultConfigPath?: string;
  readonly timeoutMs?: number;
  readonly onRuleTiming?: (timing: GitleaksRuleTiming) => void;
}): Promise<LeakScanResult> {
  const probeDir = join(params.scanRoot, "empty");
  await mkdir(probeDir, { recursive: true, mode: 0o700 });
  const probe = await runTimedGitleaks(
    {
      subcommand: "dir",
      targetDir: probeDir,
      mode: "default",
      env: params.env,
      gitleaksBin: params.gitleaksBin,
      ...(params.defaultConfigPath !== undefined ? { configPath: params.defaultConfigPath } : {}),
      ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
    },
    params.onRuleTiming,
  );
  if (probe.kind === "missing_binary") return { kind: "missing_binary" };
  if (probe.kind === "error") return { kind: "error", category: "secret", message: probe.message };
  return { kind: "clean" };
}

export async function scanVirtualFiles(params: {
  readonly files: readonly ScanVirtualFile[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly gitleaksBin: string;
  readonly defaultConfigPath?: string;
  readonly privateConfigPath?: string;
  readonly timeoutMs?: number;
  readonly onRuleTiming?: (timing: GitleaksRuleTiming) => void;
}): Promise<LeakScanResult> {
  if (!(await hasExecutableCommand(params.gitleaksBin, params.env))) {
    return { kind: "missing_binary" };
  }
  const scanRoot = await mkdtemp(join(tmpdir(), "orca-gl-scan-"));
  await chmod(scanRoot, 0o700);
  const sharedOpts = {
    env: params.env,
    gitleaksBin: params.gitleaksBin,
    ...(params.defaultConfigPath !== undefined ? { defaultConfigPath: params.defaultConfigPath } : {}),
    ...(params.privateConfigPath !== undefined ? { privateConfigPath: params.privateConfigPath } : {}),
    ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
    ...(params.onRuleTiming !== undefined ? { onRuleTiming: params.onRuleTiming } : {}),
  };

  try {
    const { files: allFiles, relPathTokens } = groupMaterializedFiles(params.files);
    if (allFiles.length === 0) {
      return await probeEmptyScanDir({ scanRoot, ...sharedOpts });
    }
    const batches = partitionIntoBatches(allFiles);
    const rawFindings: LeakFinding[] = [];
    for (const [batchIdx, batch] of batches.entries()) {
      const failure = await scanSingleBatch({
        batchDir: join(scanRoot, `b${String(batchIdx)}`),
        items: batch.items,
        ...sharedOpts,
        findings: rawFindings,
      });
      if (failure !== null) return failure;
    }
    const redacted = finalizeRedactedFindings(rawFindings, relPathTokens);
    return redacted.length > 0 ? { kind: "leaks", findings: redacted } : { kind: "clean" };
  } finally {
    await rm(scanRoot, { recursive: true, force: true });
  }
}

function contentItemToVirtualFile(item: ScanContentItem, index: number): ScanVirtualFile {
  const safeBase =
    item.safeLocationPrefix?.trim() ??
    (item.relPath !== undefined
      ? `item #${String(index + 1)} (${formatPathToken(item.relPath)})`
      : item.locationPrefix);
  const lines: ScanSourceLine[] = [];
  if (item.lines !== undefined) {
    lines.push(...item.lines);
  }
  if (item.text !== undefined && item.text.length > 0) {
    const trimmed = item.text.endsWith("\n") ? item.text.slice(0, -1) : item.text;
    for (const [idx, text] of trimmed.split("\n").entries()) {
      lines.push({ location: `${safeBase} line ${String(idx + 1)}`, text });
    }
  }
  if (item.bytes !== undefined && item.bytes.length > 0) {
    lines.push(...decodeBytesToScanLines(item.bytes, safeBase));
  }
  return {
    ...(item.relPath !== undefined ? { relPath: item.relPath } : {}),
    locationPrefix: safeBase,
    safeLocationPrefix:
      item.safeLocationPrefix ?? `item #${String(index + 1)}`,
    lines,
  };
}

/**
 * High-level scan entry: accepts arbitrary text, raw bytes (UTF-8/UTF-16/binary),
 * or pre-split lines with optional file paths, and returns redacted category + location findings.
 */
export function scanContentItems(params: {
  readonly items: readonly ScanContentItem[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly gitleaksBin: string;
  readonly defaultConfigPath?: string;
  readonly privateConfigPath?: string;
  readonly timeoutMs?: number;
  readonly onRuleTiming?: (timing: GitleaksRuleTiming) => void;
}): Promise<LeakScanResult> {
  return scanVirtualFiles({
    files: params.items.map(contentItemToVirtualFile),
    env: params.env,
    gitleaksBin: params.gitleaksBin,
    ...(params.defaultConfigPath !== undefined ? { defaultConfigPath: params.defaultConfigPath } : {}),
    ...(params.privateConfigPath !== undefined ? { privateConfigPath: params.privateConfigPath } : {}),
    ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
    ...(params.onRuleTiming !== undefined ? { onRuleTiming: params.onRuleTiming } : {}),
  });
}

export function scanLines(params: {
  readonly lines: readonly ScanSourceLine[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly gitleaksBin: string;
  readonly defaultConfigPath?: string;
  readonly privateConfigPath?: string;
  readonly timeoutMs?: number;
  readonly onRuleTiming?: (timing: GitleaksRuleTiming) => void;
}): Promise<LeakScanResult> {
  return scanVirtualFiles({
    files: params.lines.length > 0 ? [{ locationPrefix: "text", lines: params.lines }] : [],
    env: params.env,
    gitleaksBin: params.gitleaksBin,
    ...(params.defaultConfigPath !== undefined ? { defaultConfigPath: params.defaultConfigPath } : {}),
    ...(params.privateConfigPath !== undefined ? { privateConfigPath: params.privateConfigPath } : {}),
    ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
    ...(params.onRuleTiming !== undefined ? { onRuleTiming: params.onRuleTiming } : {}),
  });
}
