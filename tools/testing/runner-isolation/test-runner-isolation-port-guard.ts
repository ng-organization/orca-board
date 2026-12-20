import { Server, Socket } from "node:net";
import { DEFAULT_SERVER_PORT, ORCA_PORT_ENV } from "@orca-board/host-runtime";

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
  readonly registeredHookFiles: Set<string>;
  readonly cleanupCompletedFiles: Set<string>;
  readonly pendingViolations: Map<string, UnitPortViolation>;
}

const localState: UnitPortGuardState = {
  registeredHookFiles: new Set<string>(),
  cleanupCompletedFiles: new Set<string>(),
  pendingViolations: new Map<string, UnitPortViolation>(),
};

function isUnitPortGuardState(value: unknown): value is UnitPortGuardState {
  return (
    typeof value === "object" &&
    value !== null &&
    Reflect.get(value, "registeredHookFiles") instanceof Set &&
    Reflect.get(value, "cleanupCompletedFiles") instanceof Set &&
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

function sendUnhandledViolation(worker: object | null, err: Error, violation: UnitPortViolation): unknown {
  if (worker === null) return undefined;
  const rpc: unknown = Reflect.get(worker, "rpc");
  if (typeof rpc !== "object" || rpc === null) return undefined;
  const onUnhandledError: unknown = Reflect.get(rpc, "onUnhandledError");
  if (typeof onUnhandledError !== "function") return undefined;
  const payload = Object.assign(err, {
    VITEST_TEST_PATH: violation.filePath,
    ...(violation.testName.length > 0 ? { VITEST_TEST_NAME: violation.testName } : {}),
  });
  return Reflect.apply(onUnhandledError, rpc, [payload, "Unit Port Isolation Violation"]);
}

function recordUnitPortViolation(code: GuardErrorCode, target: ConnectTarget, error: Error): void {
  const { filePath, testName } = getCurrentTestLocation();
  const violation: UnitPortViolation = { code, filePath, testName, message: error.message, count: 1 };
  const state = getGuardState();
  if (state.cleanupCompletedFiles.has(filePath)) {
    void sendUnhandledViolation(getWorkerObject(), error, violation);
    return;
  }
  const key = `${filePath}\0${testName}\0${target.endpoint}`;
  const existing = state.pendingViolations.get(key);
  if (existing !== undefined) {
    existing.count += 1;
    return;
  }
  state.pendingViolations.set(key, violation);
}

function drainPendingViolations(): UnitPortViolation[] {
  const state = getGuardState();
  if (state.pendingViolations.size === 0) return [];
  const list = [...state.pendingViolations.values()];
  state.pendingViolations.clear();
  return list;
}

function flushPendingViolationsOrThrow(): void {
  const violations = drainPendingViolations();
  if (violations.length > 0) throw createViolationsSummaryError(violations);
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
  const worker = getWorkerObject();
  if (worker === null) return;
  const fileKey = nonEmptyString(Reflect.get(worker, "filepath")) ?? "<unknown-file>";
  const state = getGuardState();
  if (state.registeredHookFiles.has(fileKey)) return;
  state.registeredHookFiles.add(fileKey);

  const { afterAll, afterEach } = await import("vitest");
  afterEach(flushPendingViolationsOrThrow);
  afterAll(flushPendingViolationsOrThrow);

  const onCleanup: unknown = Reflect.get(worker, "onCleanup");
  if (typeof onCleanup === "function") {
    Reflect.apply(onCleanup, worker, [
      async () => {
        state.cleanupCompletedFiles.add(fileKey);
        const remaining = drainPendingViolations();
        const first = remaining[0];
        if (first !== undefined) {
          await sendUnhandledViolation(worker, createViolationsSummaryError(remaining), first);
        }
      },
    ]);
  }
}
