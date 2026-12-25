import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { buildCiCheckEnv } from "../../ci-guards/ci-env/ci-env.ts";
import type { ProcessGroupSupervisor } from "./check-push-process-group.ts";
import { formatUnknownError } from "../check-shared.ts";

const PackageBinSchema = z.object({
  bin: z.union([z.string(), z.record(z.string(), z.string())]),
});

export type StepOutcome =
  | {
      readonly ok: true;
      readonly skipped: boolean;
      readonly output: string;
      readonly durationSec: number;
    }
  | {
      readonly ok: false;
      readonly failureKind: "exit" | "signal" | "launch";
      readonly exitCode: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly detail: string;
      readonly output: string;
      readonly durationSec: number;
    };

export async function resolveLocalPackageBin(
  repoRoot: string,
  pkgName: string,
  binName: string,
): Promise<string> {
  const pkgJsonLink = join(repoRoot, "node_modules", pkgName, "package.json");
  const realPkgJson = await realpath(pkgJsonLink);
  const raw = await readFile(realPkgJson, "utf8");
  const parsed = parseJson(raw, PackageBinSchema);
  const relBin = typeof parsed.bin === "string" ? parsed.bin : parsed.bin[binName];
  if (relBin === undefined || relBin.length === 0) {
    throw new Error(`包 ${pkgName} 未声明可执行入口 ${binName}`);
  }
  const binPath = resolve(dirname(realPkgJson), relBin);
  await access(binPath, constants.R_OK | constants.X_OK);
  return binPath;
}

export async function resolveLocalRepoScript(repoRoot: string, relScriptPath: string): Promise<string> {
  await access(join(repoRoot, relScriptPath), constants.R_OK);
  return relScriptPath;
}

export async function spawnNodeStep(params: {
  readonly repoRoot: string;
  readonly supervisor: ProcessGroupSupervisor;
  readonly resolveInvocation: () => Promise<{ readonly entry: string; readonly args: readonly string[] } | null>;
}): Promise<StepOutcome> {
  const startedAt = performance.now();
  let invocation: { readonly entry: string; readonly args: readonly string[] } | null;
  try {
    invocation = await params.resolveInvocation();
  } catch (err: unknown) {
    return {
      ok: false,
      failureKind: "launch",
      exitCode: null,
      signal: null,
      detail: `可执行入口起不来：${formatUnknownError(err)}`,
      output: "",
      durationSec: (performance.now() - startedAt) / 1000,
    };
  }

  if (invocation === null) {
    return { ok: true, skipped: true, output: "", durationSec: (performance.now() - startedAt) / 1000 };
  }
  if (params.supervisor.isStopping()) {
    return {
      ok: false,
      failureKind: "signal",
      exitCode: null,
      signal: "SIGTERM",
      detail: "外部发信号叫停",
      output: "",
      durationSec: (performance.now() - startedAt) / 1000,
    };
  }

  return runManagedChild({
    repoRoot: params.repoRoot,
    entry: invocation.entry,
    args: invocation.args,
    supervisor: params.supervisor,
    startedAt,
  });
}

function classifyCloseOutcome(
  code: number | null,
  signal: NodeJS.Signals | null,
  output: string,
  durationSec: number,
): StepOutcome {
  if (code === 0 && signal === null) {
    return { ok: true, skipped: false, output, durationSec };
  }
  if (signal !== null || code === null) {
    return {
      ok: false,
      failureKind: "signal",
      exitCode: null,
      signal,
      detail: `被信号 ${signal ?? "UNKNOWN"} 终止`,
      output,
      durationSec,
    };
  }
  return {
    ok: false,
    failureKind: "exit",
    exitCode: code,
    signal: null,
    detail: `退出码 ${String(code)}`,
    output,
    durationSec,
  };
}

function buildLaunchErrorOutcome(err: unknown, output: string, durationSec: number): StepOutcome {
  return {
    ok: false,
    failureKind: "launch",
    exitCode: null,
    signal: null,
    detail: `子进程起不来：${formatUnknownError(err)}`,
    output,
    durationSec,
  };
}

function runManagedChild(params: {
  readonly repoRoot: string;
  readonly entry: string;
  readonly args: readonly string[];
  readonly supervisor: ProcessGroupSupervisor;
  readonly startedAt: number;
}): Promise<StepOutcome> {
  return new Promise<StepOutcome>((resolvePromise) => {
    const child = spawn(process.execPath, [params.entry, ...params.args], {
      cwd: params.repoRoot,
      env: buildCiCheckEnv(process.env),
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    const pgid = child.pid;
    if (pgid !== undefined) {
      params.supervisor.trackPgid(pgid);
    }

    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });

    let settled = false;
    const finish = (buildOutcome: (output: string, durationSec: number) => StepOutcome): void => {
      if (settled) return;
      settled = true;
      const output = Buffer.concat(chunks).toString("utf8").trim();
      const durationSec = (performance.now() - params.startedAt) / 1000;
      const finalize = (): void => {
        resolvePromise(buildOutcome(output, durationSec));
      };
      if (pgid === undefined) {
        finalize();
        return;
      }
      params.supervisor.settleFinishedPgid(pgid).then(finalize, finalize);
    };

    child.on("error", (err) => {
      finish((output, durationSec) => buildLaunchErrorOutcome(err, output, durationSec));
    });
    child.on("close", (code, signal) => {
      finish((output, durationSec) => classifyCloseOutcome(code, signal, output, durationSec));
    });
  });
}
