import { Server, Socket } from "node:net";
import { DEFAULT_SERVER_PORT, ORCA_PORT_ENV } from "@orca-board/host-runtime";

const INSTALLED_KEY = Symbol.for("orca-board.test-runner-isolation.port-guard");
const VITEST_WORKER_KEY = "__vitest_worker__";
const NON_UNIT_TEST_FILE_PATTERN = /(?:\.integration|\.e2e)\.test\.[cm]?[jt]sx?$/u;
const TEST_FILE_PATTERN = /\.test\.[cm]?[jt]sx?$/u;
const ownedServers = new Map<Server, number>();

function isUnitTestContext(): boolean {
  const worker: unknown = Reflect.get(globalThis, VITEST_WORKER_KEY);
  if (typeof worker !== "object" || worker === null) {
    return false;
  }
  const config: unknown = Reflect.get(worker, "config");
  if (typeof config === "object" && config !== null) {
    const projectName: unknown = Reflect.get(config, "name");
    if (typeof projectName === "string") {
      return projectName === "unit";
    }
  }
  const filepath: unknown = Reflect.get(worker, "filepath");
  if (typeof filepath === "string") {
    return TEST_FILE_PATTERN.test(filepath) && !NON_UNIT_TEST_FILE_PATTERN.test(filepath);
  }
  return false;
}

function isOwnedPort(port: number): boolean {
  for (const ownedPort of ownedServers.values()) {
    if (ownedPort === port) {
      return true;
    }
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
  if (typeof raw === "number") {
    return Number.isInteger(raw) ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+$/u.test(trimmed)) {
      return Number.parseInt(trimmed, 10);
    }
  }
  return null;
}

function extractTargetPort(args: readonly unknown[]): number | null {
  let first: unknown = args[0];
  if (Array.isArray(first)) {
    first = first[0];
  }
  if (typeof first === "object" && first !== null && "port" in first) {
    const portValue: unknown = Reflect.get(first, "port");
    return parsePortCandidate(portValue);
  }
  return parsePortCandidate(first);
}

function createBlockedPortError(operation: "listen" | "connect"): Error {
  const message =
    `Refused ${operation} on port ${String(DEFAULT_SERVER_PORT)} in test runner: ` +
    `port ${String(DEFAULT_SERVER_PORT)} is reserved for the owner's copy. ` +
    `Use port 0 instead (listen(0), --port 0, or ${ORCA_PORT_ENV}=0).`;
  return Object.assign(new Error(message), {
    code: "ERR_ORCA_OWNER_PORT_BLOCKED",
  });
}

function createBlockedUnitPortError(port: number): Error {
  const message =
    `Blocked TCP connect to port ${String(port)} in unit test: ` +
    `unit tests are isolated from external ports not opened by this process via server.listen(0). ` +
    `Stub fetch/probes or move real-network tests to *.integration.test.ts / *.e2e.test.ts.`;
  return Object.assign(new Error(message), {
    code: "ERR_ORCA_UNIT_PORT_BLOCKED",
  });
}

function checkPortAccess(methodName: "listen" | "connect", args: readonly unknown[]): Error | null {
  const port = extractTargetPort(args);
  if (port === DEFAULT_SERVER_PORT) {
    return createBlockedPortError(methodName);
  }
  if (methodName === "connect" && port !== null && port > 0 && isUnitTestContext() && !isOwnedPort(port)) {
    return createBlockedUnitPortError(port);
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
  if (typeof original !== "function") {
    throw new Error(`Expected net.${methodName} to be a function.`);
  }
  Object.defineProperty(proto, methodName, {
    configurable: true,
    writable: true,
    value: function patchedNetMethod(this: unknown, ...args: unknown[]): unknown {
      const blockedErr = checkPortAccess(methodName, args);
      if (blockedErr !== null) {
        return onBlocked(this, blockedErr);
      }
      onAllowed?.(this);
      const result: unknown = Reflect.apply(original, this, args);
      return result;
    },
  });
}

export function installOwnerPortGuard(): void {
  if (Reflect.get(globalThis, INSTALLED_KEY) === true) {
    return;
  }
  patchPrototypeMethod(
    Server.prototype,
    "listen",
    (self, err) => {
      if (self instanceof Server) {
        process.nextTick(() => {
          self.emit("error", err);
        });
      }
      return self;
    },
    (self) => {
      if (self instanceof Server) {
        trackListeningServer(self);
      }
    },
  );
  patchPrototypeMethod(Socket.prototype, "connect", (self, err) => {
    if (self instanceof Socket) {
      process.nextTick(() => {
        self.destroy(err);
      });
    }
    return self;
  });
  Reflect.set(globalThis, INSTALLED_KEY, true);
}
