import { readFileSync, statSync } from "node:fs";
import { availableParallelism, homedir, userInfo } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { TomlError, parse as parseToml } from "smol-toml";

export const CONCURRENCY_CONFIG_FILE_NAME = "test-concurrency.toml";
export const DEFAULT_CONCURRENCY_CONFIG_PATH = join(
  import.meta.dirname,
  CONCURRENCY_CONFIG_FILE_NAME,
);

const REAL_CI_ENV_KEYS = [
  "GITHUB_RUN_ID",
  "GITLAB_CI",
  "BUILDKITE",
  "CIRCLECI",
  "TF_BUILD",
  "JENKINS_URL",
] as const;

type ConcurrencySettingKey = "max_workers_per_run" | "max_workers_per_device";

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
  return REAL_CI_ENV_KEYS.some((key) => {
    const trimmed = env[key]?.trim() ?? "";
    const lowered = trimmed.toLowerCase();
    return trimmed.length > 0 && lowered !== "false" && lowered !== "0";
  });
}

function getTrimmedEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | null {
  const trimmed = env[key]?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function getAbsEnvOrFallback(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  fallback: string,
): string {
  const val = getTrimmedEnv(env, key);
  return val !== null && isAbsolute(val) ? val : fallback;
}

function resolveAccountHome(): string {
  try {
    const candidate = userInfo().homedir.trim();
    if (isAbsolute(candidate)) return candidate;
  } catch (err: unknown) {
    if (!(err instanceof Error)) throw err;
  }
  return homedir();
}

/**
 * 与 `@orca-board/host-runtime` 的 `resolveRuntimePaths({ env })` 等价的轻量目录解析，
 * 避免 `vitest.config.ts` 顶层引入桶包造成冷启动膨胀（一致性由单测直接对照守卫）。
 */
export function resolveConcurrencyRuntimeDirs(
  env: Readonly<Record<string, string | undefined>>,
): { readonly configDir: string; readonly stateDir: string } {
  const home = getAbsEnvOrFallback(env, "HOME", resolveAccountHome());
  const orcaHomeRaw = getTrimmedEnv(env, "ORCA_HOME");
  const orcaHome = orcaHomeRaw !== null ? resolve(orcaHomeRaw) : null;
  const configDir =
    orcaHome !== null
      ? join(orcaHome, "config")
      : join(getAbsEnvOrFallback(env, "XDG_CONFIG_HOME", join(home, ".config")), "orca-board");
  const defaultStateDir =
    orcaHome !== null
      ? join(orcaHome, "state")
      : join(getAbsEnvOrFallback(env, "XDG_STATE_HOME", join(home, ".local", "state")), "orca-board");
  const stateOverride = getTrimmedEnv(env, "ORCA_STATE_DIR");
  return {
    configDir,
    stateDir: stateOverride !== null ? resolve(stateOverride) : defaultStateDir,
  };
}

function findTopLevelKeyLine(tomlText: string, key: string): number | null {
  const lines = tomlText.split(/\r?\n/u);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const trimmed = (lines[idx] ?? "").trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex > 0 && trimmed.slice(0, eqIndex).trim().replace(/^["']|["']$/gu, "") === key) {
      return idx + 1;
    }
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      if (trimmed.replace(/^\[+|\]+$/gu, "").trim().split(".")[0]?.trim() === key) return idx + 1;
    }
  }
  return null;
}

function configError(
  filePath: string,
  key: string | null,
  line: number | null,
  reason: string,
): TestConcurrencyConfigError {
  return new TestConcurrencyConfigError({ filePath, key, line, reason });
}

function parseWorkerLimitSpec(
  rawValue: unknown,
  key: ConcurrencySettingKey,
  filePath: string,
  line: number | null,
): WorkerLimitSpec {
  if (typeof rawValue === "number") {
    if (Number.isSafeInteger(rawValue) && rawValue >= 1) return { kind: "count", value: rawValue };
    throw configError(filePath, key, line, `数值 ${String(rawValue)} 不是 >= 1 的正整数`);
  }
  if (typeof rawValue === "string") {
    if (PERCENT_LIMIT_RE.test(rawValue)) {
      return { kind: "percent", value: Number.parseInt(rawValue.slice(0, -1), 10) };
    }
    throw configError(filePath, key, line, `字符串 ${JSON.stringify(rawValue)} 不是 "1%"–"100%" 的整数百分比`);
  }
  const valueDesc = Array.isArray(rawValue) ? "数组" : rawValue === null ? "null" : typeof rawValue;
  throw configError(filePath, key, line, `值类型无效（当前为 ${valueDesc}）`);
}

function parseRawToml(tomlText: string, filePath: string): Record<string, unknown> {
  try {
    return parseToml(tomlText);
  } catch (err: unknown) {
    if (err instanceof TomlError) {
      throw configError(filePath, null, err.line, `TOML 语法错误（${err.message}）`);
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
      throw configError(
        filePath,
        key,
        findTopLevelKeyLine(tomlText, key),
        `存在未知配置键 "${key}"（仅允许 ${ALLOWED_KEYS.join("、")}）`,
      );
    }
  }
  let perRun: WorkerLimitSpec | undefined;
  let perDevice: WorkerLimitSpec | undefined;
  for (const key of ALLOWED_KEYS) {
    const rawValue = doc[key];
    if (rawValue === undefined) {
      if (options.requireAllKeys) throw configError(filePath, key, null, `缺少必填配置键 "${key}"`);
      continue;
    }
    const spec = parseWorkerLimitSpec(rawValue, key, filePath, findTopLevelKeyLine(tomlText, key));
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
  if (spec.kind === "count") return spec.value;
  return Math.min(safeCores, Math.max(1, Math.floor((spec.value / 100) * safeCores)));
}

function readTomlFile(filePath: string, required: boolean): string | null {
  const info = statSync(filePath, { throwIfNoEntry: false });
  if (info === undefined) {
    if (required) throw configError(filePath, null, null, "找不到仓库默认配置文件");
    return null;
  }
  if (info.isDirectory()) throw configError(filePath, null, null, "路径是一个目录而非配置文件");
  return readFileSync(filePath, "utf8");
}

export function resolveTestConcurrencyPlan(
  options: ResolveTestConcurrencyPlanOptions = {},
): TestConcurrencyPlan {
  const env = options.env ?? process.env;
  if (isRealCiEnv(env)) return { mode: "ci-unrestricted" };
  const defaultConfigFile = options.defaultConfigFile ?? DEFAULT_CONCURRENCY_CONFIG_PATH;
  const defaults = parseConcurrencyToml(readTomlFile(defaultConfigFile, true) ?? "", defaultConfigFile, {
    requireAllKeys: true,
  });
  const { configDir, stateDir } = resolveConcurrencyRuntimeDirs(env);
  const overrideConfigFile = join(configDir, CONCURRENCY_CONFIG_FILE_NAME);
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
  const maxWorkersPerRun = Math.min(resolveWorkerCount(perRunSpec, cpuCount), maxWorkersPerDevice);
  return {
    mode: "local-capped",
    maxWorkersPerRun,
    maxWorkersPerDevice,
    stateDir,
    configDir,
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

export function resolveVitestConcurrencyTestConfig(
  options: ResolveTestConcurrencyPlanOptions = {},
): { readonly maxWorkers?: number } {
  const plan = resolveTestConcurrencyPlan(options);
  Reflect.set(globalThis, PLAN_CONTEXT_KEY, plan);
  return plan.mode === "ci-unrestricted" ? {} : { maxWorkers: plan.maxWorkersPerRun };
}

/**
 * 单元、集成两个项目在真 CI 下开满核数（vitest 默认少开一个，#1771）；本机和 e2e 不用这一份。
 * 进程数跟别的项目不同的必须另成一组，否则同一次跑到两种项目时 vitest 直接报错。
 */
export function resolveCiSuiteWorkersConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  cpuCount: number = availableParallelism(),
): { readonly maxWorkers?: number; readonly sequence?: { readonly groupOrder: number } } {
  return isRealCiEnv(env) ? { maxWorkers: cpuCount, sequence: { groupOrder: 1 } } : {};
}
