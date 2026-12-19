export const CI_CHECK_ENV: Readonly<Record<string, string>> = {
  CI: "true",
  GITHUB_ACTIONS: "true",
};

export const CI_ENV_WRAPPER_PREFIX = "node tools/run-with-ci-env.ts ";

const NON_WRAPPED_SCRIPTS: ReadonlySet<string> = new Set([
  "prepare",
  "check",
  "verify:real",
  "verify:ios",
  "release:keygen",
  "release:sign",
  "release:fingerprint",
]);

const SINGLE_PNPM_RUN_RE = /^pnpm\s+run\s+([A-Za-z0-9:_-]+)$/u;
const ANY_PNPM_RUN_RE = /\bpnpm\s+run\s+([A-Za-z0-9:_-]+)/gu;
const YAML_RUN_LINE_RE = /^(\s*)(?:-\s*)?run:\s*(.*)$/u;
const YAML_BLOCK_SCALAR_RE = /^[|>][+-]?\d*$/u;

function formatCiEnvPairs(): string {
  return Object.entries(CI_CHECK_ENV)
    .map(([key, value]) => `${key}=${value}`)
    .join(" ");
}

export const CI_ENV_NOTICE = `[orca-board] 以上检查已在与 CI 一致的环境变量（${formatCiEnvPairs()}）下运行；本地检查默认按 CI 环境执行以提前暴露工具行为差异，请勿为了本地方便去掉这些环境变量（见 Issue #60）。`;

export function buildCiCheckEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  return {
    ...baseEnv,
    ...CI_CHECK_ENV,
  };
}

function splitAndSegments(scriptCommand: string): readonly string[] {
  return scriptCommand
    .split("&&")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

function isEverySegmentWrapped(scriptCommand: string): boolean {
  const segments = splitAndSegments(scriptCommand);
  return (
    segments.length > 0 &&
    segments.every((segment) => segment.startsWith(CI_ENV_WRAPPER_PREFIX))
  );
}

function isCommentStart(line: string, idx: number): boolean {
  const prev = idx === 0 ? " " : (line[idx - 1] ?? " ");
  return line[idx] === "#" && /\s/u.test(prev);
}

function findUnquotedCommentIndex(line: string): number {
  let quote: "'" | '"' | null = null;
  for (let idx = 0; idx < line.length; idx += 1) {
    const ch = line[idx];
    if (quote === '"' && ch === "\\") {
      idx += 1;
      continue;
    }
    if (quote !== null) {
      quote = ch === quote ? null : quote;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (isCommentStart(line, idx)) {
      return idx;
    }
  }
  return -1;
}

function stripInlineComment(line: string): string {
  const commentIdx = findUnquotedCommentIndex(line);
  return commentIdx === -1 ? line : line.slice(0, commentIdx).trimEnd();
}

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function countLeadingSpaces(line: string): number {
  return line.length - line.trimStart().length;
}

function parseSingleRunLine(rawLine: string): {
  readonly blockIndent: number | null;
  readonly command: string | null;
} {
  const trimmed = rawLine.trim();
  if (trimmed.length === 0 || trimmed.startsWith("#")) {
    return { blockIndent: null, command: null };
  }
  const match = YAML_RUN_LINE_RE.exec(rawLine);
  const rest = match?.[2];
  if (match === null || rest === undefined) {
    return { blockIndent: null, command: null };
  }
  const cleanedRest = stripInlineComment(rest).trim();
  if (YAML_BLOCK_SCALAR_RE.test(cleanedRest)) {
    return { blockIndent: countLeadingSpaces(rawLine), command: null };
  }
  const singleCmd = stripWrappingQuotes(cleanedRest);
  return {
    blockIndent: null,
    command: singleCmd.length > 0 ? singleCmd : null,
  };
}

function consumeBlockLine(
  rawLine: string,
  blockIndent: number,
  commands: string[],
): boolean {
  if (rawLine.trim().length === 0) {
    return true;
  }
  if (countLeadingSpaces(rawLine) <= blockIndent) {
    return false;
  }
  const cleaned = stripInlineComment(rawLine).trim();
  if (cleaned.length > 0) {
    commands.push(cleaned);
  }
  return true;
}

function extractWorkflowRunCommands(ciWorkflowYaml: string): readonly string[] {
  const commands: string[] = [];
  let blockIndent: number | null = null;

  for (const rawLine of ciWorkflowYaml.split(/\r?\n/u)) {
    if (blockIndent !== null && consumeBlockLine(rawLine, blockIndent, commands)) {
      continue;
    }
    const parsed = parseSingleRunLine(rawLine);
    blockIndent = parsed.blockIndent;
    if (parsed.command !== null) {
      commands.push(parsed.command);
    }
  }
  return commands;
}

function extractPnpmRunSteps(commands: readonly string[]): ReadonlySet<string> {
  const steps = new Set<string>();
  for (const cmd of commands) {
    for (const match of cmd.matchAll(ANY_PNPM_RUN_RE)) {
      const name = match[1];
      if (name !== undefined) {
        steps.add(name);
      }
    }
  }
  return steps;
}

function collectWrappedScriptViolations(
  packageScripts: Readonly<Record<string, string>>,
): readonly string[] {
  const violations: string[] = [];
  let checkedCount = 0;

  for (const [scriptName, command] of Object.entries(packageScripts)) {
    if (NON_WRAPPED_SCRIPTS.has(scriptName)) {
      continue;
    }
    checkedCount += 1;
    if (!isEverySegmentWrapped(command)) {
      violations.push(
        `package.json 的脚本 "${scriptName}" 未全部通过 "${CI_ENV_WRAPPER_PREFIX.trim()}" 注入 CI 环境变量（${formatCiEnvPairs()}）。本地检查已按 CI 环境运行，请勿为了本地方便去掉包装器。`,
      );
    }
  }

  if (checkedCount === 0) {
    violations.push(
      `package.json 未定义任何检查或测试脚本；请通过 "${CI_ENV_WRAPPER_PREFIX.trim()}" 接入检查脚本。`,
    );
  }
  return violations;
}

function parseLocalCheckSteps(
  packageScripts: Readonly<Record<string, string>>,
): {
  readonly steps: ReadonlySet<string>;
  readonly violations: readonly string[];
} {
  const violations: string[] = [];
  const steps = new Set<string>();
  const checkScript = packageScripts["check"];
  if (checkScript === undefined) {
    violations.push('package.json 缺少总检查脚本 "check"；请补回并串联全部检查步骤。');
    return { steps, violations };
  }

  const segments = splitAndSegments(checkScript);
  if (segments.length === 0) {
    violations.push('package.json 的 "check" 为空；请用 pnpm run <脚本名> 串联全部检查步骤。');
    return { steps, violations };
  }

  for (const segment of segments) {
    const match = SINGLE_PNPM_RUN_RE.exec(segment);
    const stepName = match?.[1];
    if (stepName === undefined) {
      violations.push(
        `package.json 的 "check" 包含非 "pnpm run <脚本名>" 的片段 "${segment}"；请把检查抽成经 ${CI_ENV_WRAPPER_PREFIX.trim()} 包装的独立脚本再由 check 调用。`,
      );
      continue;
    }
    steps.add(stepName);
    if (packageScripts[stepName] === undefined) {
      violations.push(
        `package.json 的 "check" 调用了未定义的脚本 "${stepName}"；请在 scripts 中补齐并通过 ${CI_ENV_WRAPPER_PREFIX.trim()} 包装。`,
      );
    }
  }
  return { steps, violations };
}

function collectParityViolations(params: {
  readonly packageScripts: Readonly<Record<string, string>>;
  readonly localSteps: ReadonlySet<string>;
  readonly ciSteps: ReadonlySet<string>;
}): readonly string[] {
  const violations: string[] = [];
  if (params.ciSteps.size === 0) {
    violations.push(
      ".github/workflows/ci.yml 未在有效 run: 命令中找到任何 pnpm run 步骤；请检查工作流配置是否被误注释或删空。",
    );
    return violations;
  }

  for (const stepName of params.localSteps) {
    if (!params.ciSteps.has(stepName)) {
      violations.push(
        `package.json 的 "check" 包含 "pnpm run ${stepName}"，但 .github/workflows/ci.yml 未在有效 run: 命令中执行该步骤；请保持本地总检查与 CI 步骤双向一致。`,
      );
    }
  }

  for (const stepName of params.ciSteps) {
    if (!params.localSteps.has(stepName)) {
      violations.push(
        `.github/workflows/ci.yml 执行了 "pnpm run ${stepName}"，但 package.json 的 "check" 未包含该步骤；请保持本地总检查与 CI 步骤双向一致。`,
      );
    }
    if (params.packageScripts[stepName] === undefined) {
      violations.push(
        `.github/workflows/ci.yml 调用了 package.json 中未定义的脚本 "${stepName}"；请补齐并通过 ${CI_ENV_WRAPPER_PREFIX.trim()} 包装。`,
      );
    }
  }

  return violations;
}

export function findCiEnvConfigViolations(params: {
  readonly packageScripts: Readonly<Record<string, string>>;
  readonly ciWorkflowYaml: string;
}): readonly string[] {
  const wrappedViolations = collectWrappedScriptViolations(params.packageScripts);
  const localCheck = parseLocalCheckSteps(params.packageScripts);
  const ciSteps = extractPnpmRunSteps(
    extractWorkflowRunCommands(params.ciWorkflowYaml),
  );
  const parityViolations = collectParityViolations({
    packageScripts: params.packageScripts,
    localSteps: localCheck.steps,
    ciSteps,
  });

  return [...wrappedViolations, ...localCheck.violations, ...parityViolations];
}
