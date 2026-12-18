import { expect, it } from "vitest";
import {
  DEFAULT_SERVER_PORT,
  deriveIsolatedPort,
  resolveRuntimePaths,
} from "../index.ts";

const SAFE_ISOLATED_PORT_MIN = 15_000;
const SAFE_ISOLATED_PORT_MAX = 29_999;
const K8S_NODEPORT_MIN = 30_000;
const K8S_NODEPORT_MAX = 32_767;
const LINUX_EPHEMERAL_MIN = 32_768;
const LINUX_EPHEMERAL_MAX = 60_999;
const IANA_MACOS_EPHEMERAL_MIN = 49_152;
const IANA_MACOS_EPHEMERAL_MAX = 65_535;
const SAMPLE_COUNT = 500;
const MIN_UNIQUE_PORTS = 470;
const VIRTUAL_HOME = "/virtual/home";

const CORE_SAMPLE_DIRS: readonly string[] = [
  "/iso/a",
  "/iso/b",
  "/virtual/cache/orca-board-verify/default",
  "/virtual/cache/orca-board-verify/hc-session-1",
  "/virtual/cache/orca-board-verify/hc-session-2",
];

function buildSampleDirs(): readonly string[] {
  const dirs = [...CORE_SAMPLE_DIRS];
  let idx = 1;
  while (dirs.length < SAMPLE_COUNT) {
    const padded = String(idx).padStart(3, "0");
    const dir =
      idx % 2 === 0
        ? `/virtual/cache/orca-board-verify/instance-${padded}`
        : `/virtual/isolated/work-${padded}`;
    dirs.push(dir);
    idx += 1;
  }
  return dirs;
}

function classifyUnsafePort(port: number): string | null {
  if (!Number.isInteger(port)) {
    return `non-integer:${String(port)}`;
  }
  if (port === DEFAULT_SERVER_PORT) {
    return `owner-default:${String(port)}`;
  }
  if (port < SAFE_ISOLATED_PORT_MIN) {
    return `below-15000:${String(port)}`;
  }
  if (port >= K8S_NODEPORT_MIN && port <= K8S_NODEPORT_MAX) {
    return `k8s-nodeport:${String(port)}`;
  }
  if (port >= LINUX_EPHEMERAL_MIN && port <= LINUX_EPHEMERAL_MAX) {
    return `linux-ephemeral:${String(port)}`;
  }
  if (port >= IANA_MACOS_EPHEMERAL_MIN && port <= IANA_MACOS_EPHEMERAL_MAX) {
    return `iana-macos-ephemeral:${String(port)}`;
  }
  if (port > SAFE_ISOLATED_PORT_MAX) {
    return `above-29999:${String(port)}`;
  }
  return null;
}

function collectPortViolations(
  entries: readonly { readonly dir: string; readonly port: number }[],
): readonly string[] {
  const violations: string[] = [];
  for (const entry of entries) {
    const reason = classifyUnsafePort(entry.port);
    if (reason !== null) {
      violations.push(`${entry.dir} -> ${reason}`);
    }
  }
  return violations;
}

it("#711 验收标准 1：500 个不同实例目录的 deriveIsolatedPort 全部落在 [15000, 29999] 且避开系统临时端口与保留端口，并保持良好分布", () => {
  const sampleDirs = buildSampleDirs();
  expect(new Set(sampleDirs).size).toBe(SAMPLE_COUNT);

  const entries = sampleDirs.map((dir) => ({ dir, port: deriveIsolatedPort(dir) }));
  const violations = collectPortViolations(entries);
  const samplePreview = violations.slice(0, 5).join(", ");
  expect(
    violations.length,
    `发现 ${String(violations.length)} 个隔离端口越界（示例：${samplePreview}）`,
  ).toBe(0);

  const uniquePorts = new Set(entries.map((entry) => entry.port)).size;
  expect(uniquePorts).toBeGreaterThanOrEqual(MIN_UNIQUE_PORTS);
});

it("#711 验收标准 1：deriveIsolatedPort 对同一目录及前后空白差异返回确定一致的安全端口", () => {
  const targets = [
    ...CORE_SAMPLE_DIRS,
    "/virtual/isolated/deterministic-alpha",
    "/virtual/cache/orca-board-verify/deterministic-beta",
  ];

  const results = targets.map((dir) => {
    const first = deriveIsolatedPort(dir);
    const second = deriveIsolatedPort(dir);
    const withSpaces = deriveIsolatedPort(`  ${dir}  `);
    const withTabs = deriveIsolatedPort(`\t${dir}\n`);
    return { dir, first, second, withSpaces, withTabs };
  });

  const mismatches = results.filter(
    (item) =>
      item.first !== item.second ||
      item.first !== item.withSpaces ||
      item.first !== item.withTabs,
  );
  expect(mismatches).toEqual([]);

  const violations = collectPortViolations(
    results.map((item) => ({ dir: item.dir, port: item.first })),
  );
  const samplePreview = violations.slice(0, 5).join(", ");
  expect(
    violations.length,
    `发现 ${String(violations.length)} 个 deriveIsolatedPort 越界（示例：${samplePreview}）`,
  ).toBe(0);
});

it("#711 验收标准 1：resolveRuntimePaths 对隔离目录返回 [15000, 29999] 默认端口，非隔离时保持 owner 默认端口 47821", () => {
  const sampleDirs = buildSampleDirs();
  const entries = sampleDirs.map((dir) => {
    const resolved = resolveRuntimePaths({
      env: { HOME: VIRTUAL_HOME, ORCA_HOME: dir },
    });
    return {
      dir,
      isolated: resolved.isolated,
      port: resolved.defaultPort,
      derived: deriveIsolatedPort(dir),
    };
  });

  const notIsolatedOrDrifted = entries.filter(
    (item) => !item.isolated || item.port !== item.derived,
  );
  expect(notIsolatedOrDrifted).toEqual([]);

  const violations = collectPortViolations(
    entries.map((item) => ({ dir: item.dir, port: item.port })),
  );
  const samplePreview = violations.slice(0, 5).join(", ");
  expect(
    violations.length,
    `发现 ${String(violations.length)} 个 resolveRuntimePaths 默认端口越界（示例：${samplePreview}）`,
  ).toBe(0);

  const ownerPaths = resolveRuntimePaths({ env: { HOME: VIRTUAL_HOME } });
  expect(ownerPaths.isolated).toBe(false);
  expect(ownerPaths.defaultPort).toBe(DEFAULT_SERVER_PORT);
});
