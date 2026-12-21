import { readFileSync, statSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { findTomlPathLine, resolveRuntimePaths } from "@orca-board/host-runtime";
import { TomlError, parse as parseToml } from "smol-toml";

export const CONCURRENCY_CONFIG_FILE_NAME = "test-concurrency.toml";
export const DEFAULT_CONCURRENCY_CONFIG_PATH = join(
  import.meta.dirname,
  CONCURRENCY_CONFIG_FILE_NAME,
);

/**
 * 真实 CI 平台才会注入的运行变量（本仓 pnpm test 在本机也会注入 CI=true 与 GITHUB_ACTIONS=true，
 * 光有这两个不算真实 CI）。
 */
const REAL_CI_ENV_KEYS = [
  "GITHUB_RUN_ID",
  "GITLAB_CI",
  "BUILDKITE",
  "CIRCLECI",
  "TF_BUILD",
  "JENKINS_URL",
] as const;

type ConcurrencySettingKey =
  | "max_workers_per_run"
  | "max_workers_per_device";

const ALLOWED_KEYS: readonly ConcurrencySettingKey[] = [
  "max_workers_per_run",
  "max_workers_per_device",
];
const ALLOWED_KEY_SET: ReadonlySet<string> = new Set(ALLOWED_KEYS);
const PERCENT_LIMIT_RE = /^(?:[1-9]|[1-9][0-9]|100)%$/u;
const PLAN_CONTEXT_KEY = Symbol.for("orca-board.test-concurrency.plan-context");

export type WorkerLimitSpec =
  | { readonly kind: "count"; readonly value: number }
  | { readonly kind: "percent"; readonly value: number };

export interface ParsedConcurrencyToml {
  readonly max_workers_per_run?: WorkerLimitSpec;
  readonly max_workers_per_device?: WorkerLimitSpec;
}

export type TestConcurrencyPlan =
  | { readonly mode: "ci-unrestricted" }
  | {
      readonly mode: "local-capped";
      readonly maxWorkersPerRun: number;
      readonly maxWorkersPerDevice: number;
      readonly stateDir: string;
      readonly configDir: string;
      readonly defaultConfigFile: string;
      readonly overrideConfigFile: string;
    };

export interface ResolveTestConcurrencyPlanOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cpuCount?: number;
  readonly defaultConfigFile?: string;
}

export interface TestConcurrencyConfigErrorOptions {
  readonly filePath: string;
  readonly key: string | null;
  readonly line: number | null;
  readonly reason: string;
}

export class TestConcurrencyConfigError extends Error {
  readonly filePath: string;
  readonly key: string | null;
  readonly line: number | null;

  constructor(options: TestConcurrencyConfigErrorOptions) {
    const location =
      options.line !== null
        ? `${options.filePath}:${String(options.line)}`
        : options.filePath;
    const keyPart = options.key !== null ? ` 键 "${options.key}"` : "";
    super(
      `本机测试并发配置无效（${location}${keyPart}）：${options.reason}。请检查 ${CONCURRENCY_CONFIG_FILE_NAME}，合法值为正整数（>= 1）或 "1%"–"100%" 的整数百分比。`,
    );
    this.name = "TestConcurrencyConfigError";
    this.filePath = options.filePath;
    this.key = options.key;
    this.line = options.line;
  }
}

export function isRealCiEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  for (const key of REAL_CI_ENV_KEYS) {
    const raw = env[key];
    if (raw === undefined) continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    const lowered = trimmed.toLowerCase();
    if (lowered !== "false" && lowered !== "0") {
      return true;
    }
  }
  return false;
}

function describeInvalidValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (value === null) return "null";
  if (Array.isArray(value)) return "数组";
  return typeof value;
}

function parseWorkerLimitSpec(
  rawValue: unknown,
  key: ConcurrencySettingKey,
  filePath: string,
  line: number | null,
): WorkerLimitSpec {
  if (typeof rawValue === "number") {
    if (Number.isSafeInteger(rawValue) && rawValue >= 1) {
      return { kind: "count", value: rawValue };
    }
    throw new TestConcurrencyConfigError({
      filePath,
      key,
      line,
      reason: `数值 ${String(rawValue)} 不是 >= 1 的正整数`,
    });
  }
  if (typeof rawValue === "string") {
    if (PERCENT_LIMIT_RE.test(rawValue)) {
      return {
        kind: "percent",
        value: Number.parseInt(rawValue.slice(0, -1), 10),
      };
    }
    throw new TestConcurrencyConfigError({
      filePath,
      key,
      line,
      reason: `字符串 ${JSON.stringify(rawValue)} 不是 "1%"–"100%" 的整数百分比`,
    });
  }
  throw new TestConcurrencyConfigError({
    filePath,
    key,
    line,
    reason: `值类型无效（当前为 ${describeInvalidValue(rawValue)}）`,
  });
}

function parseRawToml(tomlText: string, filePath: string): Record<string, unknown> {
  try {
    return parseToml(tomlText);
  } catch (err: unknown) {
    if (err instanceof TomlError) {
      throw new TestConcurrencyConfigError({
        filePath,
        key: null,
        line: err.line,
        reason: `TOML 语法错误（${err.message}）`,
      });
    }
    throw err;
  }
}

export function parseConcurrencyToml(
  tomlText: string,
  filePath: string,
  options: { readonly requireAllKeys: boolean },
): ParsedConcurrencyToml {
  const doc = parseRawToml(tomlText, filePath);
  for (const key of Object.keys(doc)) {
    if (!ALLOWED_KEY_SET.has(key)) {
      throw new TestConcurrencyConfigError({
        filePath,
        key,
        line: findTomlPathLine(tomlText, [key]),
        reason: `存在未知配置键 "${key}"（仅允许 ${ALLOWED_KEYS.join("、")}）`,
      });
    }
  }

  let perRun: WorkerLimitSpec | undefined;
  let perDevice: WorkerLimitSpec | undefined;
  for (const key of ALLOWED_KEYS) {
    const rawValue = doc[key];
    if (rawValue === undefined) {
      if (options.requireAllKeys) {
        throw new TestConcurrencyConfigError({
          filePath,
          key,
          line: null,
          reason: `缺少必填配置键 "${key}"`,
        });
      }
      continue;
    }
    const spec = parseWorkerLimitSpec(rawValue, key, filePath, findTomlPathLine(tomlText, [key]));
    if (key === "max_workers_per_run") perRun = spec;
    else perDevice = spec;
  }

  return {
    ...(perRun !== undefined ? { max_workers_per_run: perRun } : {}),
    ...(perDevice !== undefined ? { max_workers_per_device: perDevice } : {}),
  };
}

export function resolveWorkerCount(spec: WorkerLimitSpec, cpuCount: number): number {
  const safeCores = Math.max(1, Math.floor(cpuCount));
  if (spec.kind === "count") {
    return spec.value;
  }
  const scaled = Math.floor((spec.value / 100) * safeCores);
  return Math.min(safeCores, Math.max(1, scaled));
}

function readTomlFile(filePath: string, required: boolean): string | null {
  const info = statSync(filePath, { throwIfNoEntry: false });
  if (info === undefined) {
    if (required) {
      throw new TestConcurrencyConfigError({
        filePath,
        key: null,
        line: null,
        reason: "找不到仓库默认配置文件",
      });
    }
    return null;
  }
  if (info.isDirectory()) {
    throw new TestConcurrencyConfigError({
      filePath,
      key: null,
      line: null,
      reason: "路径是一个目录而非配置文件",
    });
  }
  return readFileSync(filePath, "utf8");
}

export function resolveTestConcurrencyPlan(
  options: ResolveTestConcurrencyPlanOptions = {},
): TestConcurrencyPlan {
  const env = options.env ?? process.env;
  if (isRealCiEnv(env)) {
    return { mode: "ci-unrestricted" };
  }

  const defaultConfigFile = options.defaultConfigFile ?? DEFAULT_CONCURRENCY_CONFIG_PATH;
  const defaultsText = readTomlFile(defaultConfigFile, true);
  const defaults = parseConcurrencyToml(defaultsText ?? "", defaultConfigFile, {
    requireAllKeys: true,
  });

  const runtimePaths = resolveRuntimePaths({ env });
  const overrideConfigFile = join(runtimePaths.configDir, CONCURRENCY_CONFIG_FILE_NAME);
  const overrideText = readTomlFile(overrideConfigFile, false);
  const override =
    overrideText !== null && overrideText.trim().length > 0
      ? parseConcurrencyToml(overrideText, overrideConfigFile, { requireAllKeys: false })
      : {};

  const perRunSpec = override.max_workers_per_run ?? defaults.max_workers_per_run;
  const perDeviceSpec = override.max_workers_per_device ?? defaults.max_workers_per_device;
  if (perRunSpec === undefined || perDeviceSpec === undefined) {
    throw new TestConcurrencyConfigError({
      filePath: defaultConfigFile,
      key: perRunSpec === undefined ? "max_workers_per_run" : "max_workers_per_device",
      line: null,
      reason: "合并后的配置缺少并发上限键",
    });
  }

  const cpuCount = options.cpuCount ?? availableParallelism();
  const maxWorkersPerDevice = resolveWorkerCount(perDeviceSpec, cpuCount);
  const maxWorkersPerRun = Math.min(
    resolveWorkerCount(perRunSpec, cpuCount),
    maxWorkersPerDevice,
  );

  return {
    mode: "local-capped",
    maxWorkersPerRun,
    maxWorkersPerDevice,
    stateDir: runtimePaths.stateDir,
    configDir: runtimePaths.configDir,
    defaultConfigFile,
    overrideConfigFile,
  };
}

function isStoredPlan(value: unknown): value is TestConcurrencyPlan {
  if (typeof value !== "object" || value === null) return false;
  const mode: unknown = Reflect.get(value, "mode");
  if (mode === "ci-unrestricted") return true;
  return (
    mode === "local-capped" &&
    typeof Reflect.get(value, "maxWorkersPerRun") === "number" &&
    typeof Reflect.get(value, "maxWorkersPerDevice") === "number" &&
    typeof Reflect.get(value, "stateDir") === "string"
  );
}

export function getCachedConcurrencyPlan(): TestConcurrencyPlan | null {
  const stored: unknown = Reflect.get(globalThis, PLAN_CONTEXT_KEY);
  return isStoredPlan(stored) ? stored : null;
}

/**
 * 在 vitest.config.ts 顶层（test-runner-isolation-global-setup 改写环境变量之前）调用：
 * - 校验默认配置与本机覆盖，写错立刻报错退出、不跑任何测试；
 * - 缓存原始环境变量算出的 stateDir 与上限供 globalSetup 排队使用；
 * - 真实 CI 不设 maxWorkers，本机返回 `{ maxWorkers }`。
 */
export function resolveVitestConcurrencyTestConfig(
  options: ResolveTestConcurrencyPlanOptions = {},
): { readonly maxWorkers?: number } {
  const plan = resolveTestConcurrencyPlan(options);
  Reflect.set(globalThis, PLAN_CONTEXT_KEY, plan);
  if (plan.mode === "ci-unrestricted") {
    return {};
  }
  return { maxWorkers: plan.maxWorkersPerRun };
}
