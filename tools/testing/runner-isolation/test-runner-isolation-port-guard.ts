import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Server, Socket } from "node:net";
import { join } from "node:path";
import { DEFAULT_SERVER_PORT, ORCA_PORT_ENV } from "@orca-board/host-runtime";

export const UNIT_PORT_VIOLATIONS_DIR_NAME = "unit-port-violations";

const INSTALLED_KEY = Symbol.for("orca-board.test-runner-isolation.port-guard");
const STATE_KEY = Symbol.for("orca-board.test-runner-isolation.unit-port-guard-state");
const VITEST_WORKER_KEY = "__vitest_worker__";
const NON_UNIT_TEST_FILE_PATTERN = /(?:\.integration|\.e2e)\.test\.[cm]?[jt]sx?$/u;
const TEST_FILE_PATTERN = /\.test\.[cm]?[jt]sx?$/u;
const DEFAULT_CONNECT_HOST = "localhost";
const ownedServers = new Map<Server, number>();

type GuardErrorCode = "ERR_ORCA_OWNER_PORT_BLOCKED" | "ERR_ORCA_UNIT_PORT_BLOCKED";

interface ConnectTarget {
  readonly host: string;
  readonly port: number;
  readonly endpoint: string;
}

interface UnitPortViolation {
  readonly code: GuardErrorCode;
  readonly filePath: string;
  readonly testName: string;
  readonly message: string;
  count: number;
}

interface UnitPortGuardState {
  violationsDir: string | null;
  readonly pendingViolations: Map<string, UnitPortViolation>;
}

const localState: UnitPortGuardState = {
  violationsDir: null,
  pendingViolations: new Map<string, UnitPortViolation>(),
};

function isUnitPortGuardState(value: unknown): value is UnitPortGuardState {
  return (
    typeof value === "object" &&
    value !== null &&
    "violationsDir" in value &&
    Reflect.get(value, "pendingViolations") instanceof Map
  );
}

function getGuardState(): UnitPortGuardState {
  const existing: unknown = Reflect.get(globalThis, STATE_KEY);
  if (isUnitPortGuardState(existing)) return existing;
  Reflect.set(globalThis, STATE_KEY, localState);
  return localState;
}

function getWorkerObject(): object | null {
  const worker: unknown = Reflect.get(globalThis, VITEST_WORKER_KEY);
  return typeof worker === "object" && worker !== null ? worker : null;
}

function nonEmptyString(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isUnitTestContext(): boolean {
  const worker = getWorkerObject();
  if (worker === null) return false;
  const config: unknown = Reflect.get(worker, "config");
  if (typeof config === "object" && config !== null) {
    const projectName: unknown = Reflect.get(config, "name");
    if (typeof projectName === "string") return projectName === "unit";
  }
  const filepath = nonEmptyString(Reflect.get(worker, "filepath"));
  return filepath !== null && TEST_FILE_PATTERN.test(filepath) && !NON_UNIT_TEST_FILE_PATTERN.test(filepath);
}

function getCurrentTestLocation(): { readonly filePath: string; readonly testName: string } {
  const worker = getWorkerObject();
  if (worker === null) return { filePath: "<unknown-file>", testName: "" };
  const filePath = nonEmptyString(Reflect.get(worker, "filepath")) ?? "<unknown-file>";
  const current: unknown = Reflect.get(worker, "current");
  const testName =
    typeof current === "object" && current !== null
      ? (nonEmptyString(Reflect.get(current, "name")) ?? "")
      : "";
  return { filePath, testName };
}

function formatLocation(filePath: string, testName: string): string {
  return testName.length > 0 ? `${filePath} > ${testName}` : filePath;
}

function formatEndpoint(host: string, port: number): string {
  const displayHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `${displayHost}:${String(port)}`;
}

function isOwnedPort(port: number): boolean {
  for (const ownedPort of ownedServers.values()) {
    if (ownedPort === port) return true;
  }
  return false;
}

function trackListeningServer(server: Server): void {
  server.prependOnceListener("listening", () => {
    const addr = server.address();
    if (typeof addr === "object" && addr !== null && typeof addr.port === "number" && addr.port > 0) {
      ownedServers.set(server, addr.port);
      server.prependOnceListener("close", () => {
        ownedServers.delete(server);
      });
    }
  });
}

function parsePortCandidate(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isInteger(raw) ? raw : null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+$/u.test(trimmed)) return Number.parseInt(trimmed, 10);
  }
  return null;
}

function extractConnectTarget(args: readonly unknown[]): ConnectTarget | null {
  let first: unknown = args[0];
  let second: unknown = args[1];
  if (Array.isArray(first)) {
    second = first[1];
    first = first[0];
  }
  if (typeof first === "object" && first !== null && "port" in first) {
    const port = parsePortCandidate(Reflect.get(first, "port"));
    if (port === null) return null;
    const host =
      nonEmptyString(Reflect.get(first, "host")) ??
      nonEmptyString(Reflect.get(first, "hostname")) ??
      nonEmptyString(Reflect.get(first, "servername")) ??
      DEFAULT_CONNECT_HOST;
    return { host, port, endpoint: formatEndpoint(host, port) };
  }
  const port = parsePortCandidate(first);
  if (port === null) return null;
  const host = nonEmptyString(second) ?? DEFAULT_CONNECT_HOST;
  return { host, port, endpoint: formatEndpoint(host, port) };
}

function createBlockedError(code: GuardErrorCode, operation: "listen" | "connect", endpoint: string, location?: string): Error {
  const where = location !== undefined ? ` (${location})` : "";
  const message =
    code === "ERR_ORCA_OWNER_PORT_BLOCKED"
      ? `Refused ${operation} on ${endpoint} in test runner${where}: port ${String(DEFAULT_SERVER_PORT)} is reserved for the owner's copy. Use port 0 instead (listen(0), --port 0, or ${ORCA_PORT_ENV}=0).`
      : `Blocked TCP connect to ${endpoint} in unit test${where}: unit tests are isolated from external ports not opened by this process via server.listen(0). Stub fetch/probes or move real-network tests to *.integration.test.ts / *.e2e.test.ts.`;
  return Object.assign(new Error(message), { code });
}

function createViolationsSummaryError(violations: readonly UnitPortViolation[]): Error {
  const first = violations[0];
  const code = first?.code ?? "ERR_ORCA_UNIT_PORT_BLOCKED";
  const format = (v: UnitPortViolation): string => `${v.message}${v.count > 1 ? ` (x${String(v.count)})` : ""}`;
  if (violations.length === 1 && first !== undefined) {
    return Object.assign(new Error(format(first)), { code });
  }
  const lines = violations.map((v) => `- ${format(v)}`);
  return Object.assign(
    new Error(`Blocked ${String(violations.length)} TCP connect attempt(s) in unit test:\n${lines.join("\n")}`),
    { code },
  );
}

function getProcessViolationFile(violationsDir: string): string {
  return join(violationsDir, `${String(process.pid)}.tsv`);
}

function encodeViolationLine(v: UnitPortViolation): string {
  return [v.code, String(v.count), encodeURIComponent(v.filePath), encodeURIComponent(v.testName), encodeURIComponent(v.message)].join("\t");
}

function persistPendingViolations(state: UnitPortGuardState): void {
  if (state.violationsDir === null) return;
  const filePath = getProcessViolationFile(state.violationsDir);
  if (state.pendingViolations.size === 0) {
    rmSync(filePath, { force: true });
    return;
  }
  mkdirSync(state.violationsDir, { recursive: true, mode: 0o700 });
  const content = [...state.pendingViolations.values()].map(encodeViolationLine).join("\n");
  writeFileSync(filePath, content, "utf8");
}

function parsePersistedViolationLine(line: string): UnitPortViolation | null {
  const parts = line.split("\t");
  const [code, rawCount, encFile, encTest, encMessage] = parts;
  if (
    parts.length !== 5 ||
    (code !== "ERR_ORCA_OWNER_PORT_BLOCKED" && code !== "ERR_ORCA_UNIT_PORT_BLOCKED") ||
    rawCount === undefined ||
    !/^\d+$/u.test(rawCount) ||
    encFile === undefined ||
    encTest === undefined ||
    encMessage === undefined
  ) {
    return null;
  }
  const count = Number.parseInt(rawCount, 10);
  if (count < 1) return null;
  return {
    code,
    count,
    filePath: decodeURIComponent(encFile),
    testName: decodeURIComponent(encTest),
    message: decodeURIComponent(encMessage),
  };
}

function readPersistedViolationsFromFile(filePath: string): UnitPortViolation[] {
  const results: UnitPortViolation[] = [];
  for (const line of readFileSync(filePath, "utf8").split("\n")) {
    if (line.length === 0) continue;
    const entry = parsePersistedViolationLine(line);
    if (entry !== null) results.push(entry);
  }
  return results;
}

function recordUnitPortViolation(code: GuardErrorCode, target: ConnectTarget, error: Error): void {
  const { filePath, testName } = getCurrentTestLocation();
  const state = getGuardState();
  const key = `${filePath}\0${testName}\0${target.endpoint}`;
  const existing = state.pendingViolations.get(key);
  if (existing !== undefined) {
    existing.count += 1;
  } else {
    state.pendingViolations.set(key, { code, filePath, testName, message: error.message, count: 1 });
  }
  persistPendingViolations(state);
}

function flushPendingViolationsOrThrow(): void {
  const state = getGuardState();
  if (state.pendingViolations.size === 0) return;
  const list = [...state.pendingViolations.values()];
  state.pendingViolations.clear();
  persistPendingViolations(state);
  throw createViolationsSummaryError(list);
}

function checkPortAccess(methodName: "listen" | "connect", args: readonly unknown[]): Error | null {
  const target = extractConnectTarget(args);
  if (target === null) return null;
  if (target.port === DEFAULT_SERVER_PORT) {
    return createBlockedError("ERR_ORCA_OWNER_PORT_BLOCKED", methodName, target.endpoint);
  }
  if (methodName === "connect" && target.port > 0 && isUnitTestContext() && !isOwnedPort(target.port)) {
    const { filePath, testName } = getCurrentTestLocation();
    const err = createBlockedError("ERR_ORCA_UNIT_PORT_BLOCKED", methodName, target.endpoint, formatLocation(filePath, testName));
    recordUnitPortViolation("ERR_ORCA_UNIT_PORT_BLOCKED", target, err);
    return err;
  }
  return null;
}

function patchPrototypeMethod(
  proto: object,
  methodName: "listen" | "connect",
  onBlocked: (instance: unknown, err: Error) => unknown,
  onAllowed?: (instance: unknown) => void,
): void {
  const original: unknown = Reflect.get(proto, methodName);
  if (typeof original !== "function") throw new Error(`Expected net.${methodName} to be a function.`);
  Object.defineProperty(proto, methodName, {
    configurable: true,
    writable: true,
    value: function patchedNetMethod(this: unknown, ...args: unknown[]): unknown {
      const blockedErr = checkPortAccess(methodName, args);
      if (blockedErr !== null) return onBlocked(this, blockedErr);
      onAllowed?.(this);
      const result: unknown = Reflect.apply(original, this, args);
      return result;
    },
  });
}

export function setUnitPortViolationsDir(dir: string | null): void {
  getGuardState().violationsDir = dir;
}

export function assertNoPersistedUnitPortViolations(runRoot: string): void {
  const dir = join(runRoot, UNIT_PORT_VIOLATIONS_DIR_NAME);
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(".tsv")).sort();
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return;
    throw err;
  }
  const violations = names.flatMap((name) => readPersistedViolationsFromFile(join(dir, name)));
  if (violations.length > 0) throw createViolationsSummaryError(violations);
}

export function installOwnerPortGuard(): void {
  if (Reflect.get(globalThis, INSTALLED_KEY) === true) return;
  patchPrototypeMethod(
    Server.prototype,
    "listen",
    (self, err) => {
      if (self instanceof Server) process.nextTick(() => self.emit("error", err));
      return self;
    },
    (self) => {
      if (self instanceof Server) trackListeningServer(self);
    },
  );
  patchPrototypeMethod(Socket.prototype, "connect", (self, err) => {
    if (self instanceof Socket) process.nextTick(() => self.destroy(err));
    return self;
  });
  Reflect.set(globalThis, INSTALLED_KEY, true);
}

export async function registerUnitPortGuardHooks(): Promise<void> {
  if (!isUnitTestContext()) return;
  const { afterAll, afterEach } = await import("vitest");
  afterEach(flushPendingViolationsOrThrow);
  afterAll(flushPendingViolationsOrThrow);
}
