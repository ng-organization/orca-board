import { delimiter, join, relative, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { formatUnknownError } from "../quality/check-shared.ts";
import { isExecutableFile } from "../guard/scan/fs-binary.ts";
import { captureCommand } from "../guard/scan/types.ts";
import type { WorkflowViolation } from "./policy.ts";

const PINNED_ACTIONLINT_VERSION = "1.7.12";

const ActionlintDiagnosticSchema = z.object({
  message: z.string(),
  filepath: z.string(),
  line: z.number().int().positive(),
  column: z.number().int().positive(),
  kind: z.string(),
});

const ActionlintOutputSchema = z.array(ActionlintDiagnosticSchema);

async function findExecutableInPath(
  binaryName: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  for (const dir of (env["PATH"] ?? "").split(delimiter)) {
    if (dir.length === 0) continue;
    const candidate = join(dir, binaryName);
    if (await isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

async function verifyPinnedActionlintVersion(params: {
  readonly bin: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<void> {
  const res = await captureCommand(
    params.bin,
    ["-version"],
    params.cwd,
    params.env,
  );
  const firstLine = res.stdout.split(/\r?\n/u)[0]?.trim() ?? "";
  if (res.exitCode !== 0 || firstLine !== PINNED_ACTIONLINT_VERSION) {
    const actualDesc =
      firstLine.length > 0
        ? `实际版本 "${firstLine}"`
        : `退出码 ${String(res.exitCode)} 且无版本输出`;
    throw new Error(
      `actionlint 版本不匹配（"${params.bin}"：${actualDesc}，要求精确版本 ${PINNED_ACTIONLINT_VERSION}）。请运行 tools/install-actionlint.sh 安装固定版本。`,
    );
  }
}

export async function resolveActionlintBinary(params: {
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly explicitBin?: string;
}): Promise<string> {
  const env = params.env ?? process.env;
  const explicit =
    params.explicitBin?.trim() ?? env["ORCA_BOARD_ACTIONLINT_BIN"]?.trim();
  let chosen: string | null = null;
  if (explicit !== undefined && explicit.length > 0) {
    if (!(await isExecutableFile(explicit))) {
      throw new Error(
        `指定的 actionlint 不可执行："${explicit}"。请运行 tools/install-actionlint.sh 安装固定版本（${PINNED_ACTIONLINT_VERSION}）。`,
      );
    }
    chosen = explicit;
  }

  if (chosen === null) {
    const localCached = join(
      params.cwd,
      "node_modules",
      ".cache",
      "orca-board",
      "bin",
      "actionlint",
    );
    if (await isExecutableFile(localCached)) {
      chosen = localCached;
    }
  }

  if (chosen === null) {
    chosen = await findExecutableInPath("actionlint", env);
  }

  if (chosen === null) {
    throw new Error(
      `未找到 actionlint 可执行文件。请先运行 tools/install-actionlint.sh 安装固定版本（${PINNED_ACTIONLINT_VERSION}）到仓内缓存，再重跑 pnpm run check:workflows。`,
    );
  }

  await verifyPinnedActionlintVersion({ bin: chosen, cwd: params.cwd, env });
  return chosen;
}

function normalizeDiagnosticPath(cwd: string, rawFilePath: string): string {
  const absPath = resolve(cwd, rawFilePath);
  const relPath = relative(cwd, absPath).replace(/\\/gu, "/");
  return relPath.length > 0 && !relPath.startsWith("..") ? relPath : rawFilePath;
}

function parseStrictActionlintOutcome(params: {
  readonly cwd: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}): readonly WorkflowViolation[] {
  const trimmedOut = params.stdout.trim();
  if (params.exitCode === 0) {
    let parsed: z.infer<typeof ActionlintOutputSchema>;
    try {
      parsed = parseJson(trimmedOut, ActionlintOutputSchema);
    } catch (err: unknown) {
      throw new Error(
        `actionlint 返回 0 但未输出合法 JSON 空数组（${formatUnknownError(err)}），怀疑二进制无效，已拦截`,
        { cause: err },
      );
    }
    if (parsed.length !== 0) {
      throw new Error(
        `actionlint 返回 0 但输出了 ${String(parsed.length)} 条诊断，状态异常，已拦截`,
      );
    }
    return [];
  }

  if (params.exitCode === 1) {
    let diagnostics: z.infer<typeof ActionlintOutputSchema>;
    try {
      diagnostics = parseJson(trimmedOut, ActionlintOutputSchema);
    } catch (err: unknown) {
      throw new Error(
        `actionlint 返回 1 但诊断输出无法解析为 JSON（${formatUnknownError(err)}）`,
        { cause: err },
      );
    }
    if (diagnostics.length === 0) {
      throw new Error("actionlint 返回 1 但诊断列表为空，状态异常，已拦截");
    }
    return diagnostics.map((item): WorkflowViolation => ({
      path: normalizeDiagnosticPath(params.cwd, item.filepath),
      rule: `actionlint/${item.kind}`,
      line: item.line,
      column: item.column,
      message: item.message,
    }));
  }

  const errDetail = params.stderr.trim();
  throw new Error(
    `actionlint 以异常退出码 ${String(params.exitCode)} 结束${errDetail.length > 0 ? `：${errDetail}` : ""}`,
  );
}

export async function runActionlintOnFiles(params: {
  readonly cwd: string;
  readonly workflowPaths: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly actionlintBin?: string;
}): Promise<readonly WorkflowViolation[]> {
  if (params.workflowPaths.length === 0) {
    return [];
  }
  const env = params.env ?? process.env;
  const bin = await resolveActionlintBinary({
    cwd: params.cwd,
    env,
    ...(params.actionlintBin !== undefined
      ? { explicitBin: params.actionlintBin }
      : {}),
  });

  const res = await captureCommand(
    bin,
    [
      "-shellcheck=",
      "-pyflakes=",
      "-format",
      "{{json .}}",
      "--",
      ...params.workflowPaths,
    ],
    params.cwd,
    env,
  );

  return parseStrictActionlintOutcome({
    cwd: params.cwd,
    exitCode: res.exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
  });
}
