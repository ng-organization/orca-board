import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveRuntimePaths } from "@orca-board/host-runtime";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONCURRENCY_CONFIG_FILE_NAME,
  DEFAULT_CONCURRENCY_CONFIG_PATH,
  TestConcurrencyConfigError,
  isRealCiEnv,
  parseConcurrencyToml,
  resolveConcurrencyRuntimeDirs,
  resolveTestConcurrencyPlan,
  resolveWorkerCount,
} from "./test-concurrency-config.ts";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-concurrency-cfg-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("isRealCiEnv", () => {
  it("不把本仓本机注入的 CI=true 与 GITHUB_ACTIONS=true 当作真实 CI", () => {
    expect(isRealCiEnv({})).toBe(false);
    expect(isRealCiEnv({ CI: "true", GITHUB_ACTIONS: "true" })).toBe(false);
    expect(isRealCiEnv({ GITHUB_RUN_ID: "", GITLAB_CI: "false", BUILDKITE: "0" })).toBe(false);
  });

  it.each([
    { env: { GITHUB_RUN_ID: "123456" }, label: "GITHUB_RUN_ID" },
    { env: { GITLAB_CI: "true" }, label: "GITLAB_CI" },
    { env: { BUILDKITE: "true" }, label: "BUILDKITE" },
    { env: { CIRCLECI: "true" }, label: "CIRCLECI" },
    { env: { TF_BUILD: "True" }, label: "TF_BUILD" },
    { env: { JENKINS_URL: "https://ci.example.test/" }, label: "JENKINS_URL" },
  ])("识别真实 CI 变量 $label", ({ env }) => {
    expect(isRealCiEnv(env)).toBe(true);
  });
});

describe("parseConcurrencyToml 与仓库默认配置", () => {
  it("仓库默认配置文件存在、合法，且 max_workers_per_run 为小于 100% 的百分比", () => {
    const raw = readFileSync(DEFAULT_CONCURRENCY_CONFIG_PATH, "utf8");
    const parsed = parseConcurrencyToml(raw, DEFAULT_CONCURRENCY_CONFIG_PATH, {
      requireAllKeys: true,
    });
    expect(parsed.max_workers_per_run?.kind).toBe("percent");
    expect(parsed.max_workers_per_run?.value).toBeGreaterThanOrEqual(1);
    expect(parsed.max_workers_per_run?.value).toBeLessThan(100);
    expect(parsed.max_workers_per_device).toBeDefined();
  });

  it("支持正整数与 1%–100% 整数百分比，并支持覆盖文件省略部分键", () => {
    const partial = parseConcurrencyToml('max_workers_per_run = "50%"\n', CONCURRENCY_CONFIG_FILE_NAME, {
      requireAllKeys: false,
    });
    expect(partial).toEqual({
      max_workers_per_run: { kind: "percent", value: 50 },
    });

    const both = parseConcurrencyToml(
      'max_workers_per_run = 3\nmax_workers_per_device = "100%"\n',
      CONCURRENCY_CONFIG_FILE_NAME,
      { requireAllKeys: true },
    );
    expect(both).toEqual({
      max_workers_per_run: { kind: "count", value: 3 },
      max_workers_per_device: { kind: "percent", value: 100 },
    });
  });
});

describe("parseConcurrencyToml 越界与语法错误处理", () => {
  it.each([
    { key: "max_workers_per_run", toml: "max_workers_per_run = 0" },
    { key: "max_workers_per_run", toml: "max_workers_per_run = -2" },
    { key: "max_workers_per_run", toml: "max_workers_per_run = 1.5" },
    { key: "max_workers_per_run", toml: 'max_workers_per_run = "0%"' },
    { key: "max_workers_per_run", toml: 'max_workers_per_run = "101%"' },
    { key: "max_workers_per_run", toml: 'max_workers_per_run = "25.5%"' },
    { key: "max_workers_per_run", toml: 'max_workers_per_run = "lots"' },
    { key: "max_workers_per_run", toml: "max_workers_per_run = true" },
    { key: "max_workers_per_device", toml: "max_workers_per_device = 0" },
    { key: "max_workers_per_device", toml: 'max_workers_per_device = "150%"' },
    { key: "unknown_limit", toml: "unknown_limit = 2" },
  ])("非法配置 $toml 抛出带键名 $key 与文件名的错误", ({ key, toml }) => {
    let caught: unknown;
    try {
      parseConcurrencyToml(toml, `/tmp/${CONCURRENCY_CONFIG_FILE_NAME}`, {
        requireAllKeys: false,
      });
    } catch (err: unknown) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TestConcurrencyConfigError);
    const message = caught instanceof Error ? caught.message : "";
    expect(message).toContain(key);
    expect(message).toContain(CONCURRENCY_CONFIG_FILE_NAME);
  });

  it("TOML 语法错误时抛出包含配置文件名的错误", () => {
    let caught: unknown;
    try {
      parseConcurrencyToml("max_workers_per_run = [unterminated", `/tmp/${CONCURRENCY_CONFIG_FILE_NAME}`, {
        requireAllKeys: false,
      });
    } catch (err: unknown) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TestConcurrencyConfigError);
    expect(caught instanceof Error ? caught.message : "").toContain(CONCURRENCY_CONFIG_FILE_NAME);
  });
});

describe("resolveWorkerCount 与 resolveTestConcurrencyPlan", () => {
  it("按核数折算百分比，最小 1 且不超过逻辑核数", () => {
    expect(resolveWorkerCount({ kind: "percent", value: 25 }, 18)).toBe(4);
    expect(resolveWorkerCount({ kind: "percent", value: 50 }, 18)).toBe(9);
    expect(resolveWorkerCount({ kind: "percent", value: 25 }, 1)).toBe(1);
    expect(resolveWorkerCount({ kind: "percent", value: 100 }, 8)).toBe(8);
    expect(resolveWorkerCount({ kind: "count", value: 6 }, 4)).toBe(6);
  });

  it("无本机覆盖时使用仓库默认；有本机覆盖时只覆盖填写的键，并封顶避免单次超过同设备总量", () => {
    const root = createTempDir();
    const orcaHome = join(root, "orca-home");
    const env = { CI: "true", GITHUB_ACTIONS: "true", ORCA_HOME: orcaHome };

    const fromDefault = resolveTestConcurrencyPlan({ env, cpuCount: 18 });
    expect(fromDefault.mode).toBe("local-capped");
    if (fromDefault.mode !== "local-capped") throw new Error("expected local-capped");
    expect(fromDefault.maxWorkersPerRun).toBe(4);
    expect(fromDefault.maxWorkersPerDevice).toBe(9);
    expect(fromDefault.stateDir).toBe(join(orcaHome, "state"));

    mkdirSync(join(orcaHome, "config"), { recursive: true });
    writeFileSync(
      join(orcaHome, "config", CONCURRENCY_CONFIG_FILE_NAME),
      "max_workers_per_device = 2\n",
      "utf8",
    );
    const cappedToDevice = resolveTestConcurrencyPlan({ env, cpuCount: 18 });
    expect(cappedToDevice.mode).toBe("local-capped");
    if (cappedToDevice.mode !== "local-capped") throw new Error("expected local-capped");
    expect(cappedToDevice.maxWorkersPerDevice).toBe(2);
    expect(cappedToDevice.maxWorkersPerRun).toBe(2);
  });

  it("真实 CI 环境下返回 ci-unrestricted，不受本机覆盖限制", () => {
    const root = createTempDir();
    const orcaHome = join(root, "orca-home");
    mkdirSync(join(orcaHome, "config"), { recursive: true });
    writeFileSync(
      join(orcaHome, "config", CONCURRENCY_CONFIG_FILE_NAME),
      "max_workers_per_run = 1\nmax_workers_per_device = 1\n",
      "utf8",
    );
    const plan = resolveTestConcurrencyPlan({
      env: { ORCA_HOME: orcaHome, GITHUB_RUN_ID: "42" },
      cpuCount: 18,
    });
    expect(plan).toEqual({ mode: "ci-unrestricted" });
  });
});

it("resolveConcurrencyRuntimeDirs 与 @orca-board/host-runtime 的 resolveRuntimePaths 完全等价", () => {
  const samples: ReadonlyArray<Readonly<Record<string, string | undefined>>> = [
    { HOME: "/tmp/h1" },
    { HOME: "/tmp/h2", XDG_CONFIG_HOME: "/tmp/xc", XDG_STATE_HOME: "/tmp/xs" },
    { HOME: "/tmp/h3", XDG_CONFIG_HOME: "relative/path", XDG_STATE_HOME: "" },
    { HOME: "/tmp/h4", ORCA_HOME: "/tmp/oh4" },
    { HOME: "/tmp/h5", ORCA_HOME: "/tmp/oh5", ORCA_STATE_DIR: "/tmp/os5" },
  ];
  for (const env of samples) {
    const expected = resolveRuntimePaths({ env });
    expect(resolveConcurrencyRuntimeDirs(env)).toEqual({
      configDir: expected.configDir,
      stateDir: expected.stateDir,
    });
  }
});
