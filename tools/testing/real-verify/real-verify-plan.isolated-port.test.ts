import {
  DEFAULT_SERVER_PORT,
  XDG_CACHE_HOME_ENV,
  XDG_CONFIG_HOME_ENV,
} from "@orca-board/host-runtime";
import { expect, it } from "vitest";
import {
  planRealVerifyRun,
  type PlanRealVerifyResult,
  type RealVerifyPlan,
} from "./real-verify-plan.ts";

const SAFE_ISOLATED_PORT_MIN = 15_000;
const SAFE_ISOLATED_PORT_MAX = 29_999;
const EPHEMERAL_OVERLAP_MIN = 32_768;
const EPHEMERAL_OVERLAP_MAX = 65_535;
const K8S_NODEPORT_MIN = 30_000;
const K8S_NODEPORT_MAX = 32_767;
const INSTANCE_SAMPLE_COUNT = 50;
const MIN_UNIQUE_INSTANCE_PORTS = 46;

const SAFE_ENV: Readonly<Record<string, string>> = {
  HOME: "/virtual/home",
  [XDG_CONFIG_HOME_ENV]: "/virtual/config",
  [XDG_CACHE_HOME_ENV]: "/virtual/cache",
};

function unwrapPlan(result: PlanRealVerifyResult, context: string): RealVerifyPlan {
  if (!result.ok) {
    throw new Error(`Expected ok plan for ${context}, got refusal: ${result.reason}`);
  }
  return result.plan;
}

function buildInstanceNames(): readonly string[] {
  const names = ["default", "qa-1", "qa-2", "hc-session-1", "hc-session-2"];
  let idx = 1;
  while (names.length < INSTANCE_SAMPLE_COUNT) {
    names.push(`verify-run-${String(idx).padStart(3, "0")}`);
    idx += 1;
  }
  return names;
}

function classifyPlanPortViolation(port: number): string | null {
  if (!Number.isInteger(port)) {
    return `non-integer:${String(port)}`;
  }
  if (port === DEFAULT_SERVER_PORT) {
    return `owner-default:${String(port)}`;
  }
  if (port >= EPHEMERAL_OVERLAP_MIN && port <= EPHEMERAL_OVERLAP_MAX) {
    return `os-ephemeral:${String(port)}`;
  }
  if (port >= K8S_NODEPORT_MIN && port <= K8S_NODEPORT_MAX) {
    return `k8s-nodeport:${String(port)}`;
  }
  if (port < SAFE_ISOLATED_PORT_MIN || port > SAFE_ISOLATED_PORT_MAX) {
    return `out-of-range:${String(port)}`;
  }
  return null;
}

it("#711 验收标准 2：planRealVerifyRun 为多个 --instance 生成的计划端口全部落在 [15000, 29999]，不与系统临时端口和 owner 端口冲突", () => {
  const instanceNames = buildInstanceNames();
  expect(new Set(instanceNames).size).toBe(INSTANCE_SAMPLE_COUNT);

  const planned = instanceNames.map((instanceName) => {
    const argv =
      instanceName === "default"
        ? ["serve"]
        : ["--instance", instanceName, "serve"];
    const plan = unwrapPlan(planRealVerifyRun(argv, SAFE_ENV), instanceName);
    return { instanceName, port: plan.port };
  });

  const violations: string[] = [];
  for (const item of planned) {
    const reason = classifyPlanPortViolation(item.port);
    if (reason !== null) {
      violations.push(`${item.instanceName} -> ${reason}`);
    }
  }
  const preview = violations.slice(0, 5).join(", ");
  expect(
    violations.length,
    `发现 ${String(violations.length)} 个 verify:real 计划端口不安全（示例：${preview}）`,
  ).toBe(0);

  const uniquePorts = new Set(planned.map((item) => item.port)).size;
  expect(uniquePorts).toBeGreaterThanOrEqual(MIN_UNIQUE_INSTANCE_PORTS);
});

it("#711 验收标准 2：planRealVerifyRun 同实例计划端口确定一致，不同典型实例互不撞端口", () => {
  const implicitDefault = unwrapPlan(planRealVerifyRun(["serve"], SAFE_ENV), "implicit-default");
  const explicitDefault = unwrapPlan(
    planRealVerifyRun(["--instance", "default", "serve"], SAFE_ENV),
    "explicit-default",
  );
  const inlineDefault = unwrapPlan(
    planRealVerifyRun(["--instance=default", "serve"], SAFE_ENV),
    "inline-default",
  );
  expect(implicitDefault.port).toBe(explicitDefault.port);
  expect(inlineDefault.port).toBe(explicitDefault.port);

  const distinctInstances = [
    "default",
    "qa-1",
    "qa-2",
    "hc-session-a",
    "hc-session-b",
    "verify-alpha",
    "verify-beta",
    "verify-gamma",
  ] as const;

  const firstRun = distinctInstances.map((name) =>
    unwrapPlan(planRealVerifyRun(["--instance", name, "serve"], SAFE_ENV), name).port,
  );
  const secondRun = distinctInstances.map((name) =>
    unwrapPlan(planRealVerifyRun([`--instance=${name}`, "serve"], SAFE_ENV), `${name}-again`).port,
  );

  expect(secondRun).toEqual(firstRun);
  expect(new Set(firstRun).size).toBe(distinctInstances.length);

  const violations = firstRun
    .map((port, idx) => {
      const reason = classifyPlanPortViolation(port);
      const name = distinctInstances[idx] ?? "unknown";
      return reason !== null ? `${name} -> ${reason}` : null;
    })
    .filter((entry): entry is string => entry !== null);
  expect(violations).toEqual([]);
});
