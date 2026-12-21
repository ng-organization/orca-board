import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { OpenAPIHandler } from "@orpc/openapi/node";
import { implement } from "@orpc/server";
import {
  AUTHORIZATION_HEADER,
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  PAIRING_TTL_SECONDS,
  contract,
  type AgentSummary,
  type DeviceSummary,
  type ListAgentsOutput,
} from "@orca-board/contract";

export const TEST_OWNER_TOKEN = "owner_token_0123456789abcdef0123456789abcdef";
export const TEST_ROLE_TOKEN = "role_token_abcdef0123456789abcdef0123456789";
export const TEST_ONE_TIME_CODE = "one_time_code_0123456789abcdef";
export const TEST_PAIRING_SHORT_CODE = "AB23CD45";
export const TEST_DEVICE_ID_1 = "dev:0194b8c2a1f04e7b";
export const TEST_DEVICE_ID_2 = "dev:0194b8c2a1f04e7c";

const OWNER_AGENT: AgentSummary = {
  id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: "workstation",
  projectId: "repo:0123456789abcdef", name: "worker-1", parentTerminalId: null,
  roleLabel: null, groupLabel: null, provider: "claude_code", status: "working",
  waitingKind: null, statusSince: "2026-12-06T12:00:00Z", activity: "Running tests", turnSeq: 2,
};

const ROLE_AGENT: AgentSummary = { ...OWNER_AGENT, machineLabel: null };

export interface FakeBackendContext {
  readonly authHeader: string | undefined;
  readonly versionHeader: string | undefined;
}

interface FakeBackendRequestRecord {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | undefined;
  readonly contractVersion: string | undefined;
}

export interface FakeBackendHandle {
  readonly baseUrl: string;
  readonly apiBaseUrl: string;
  readonly port: number;
  readonly requests: FakeBackendRequestRecord[];
  readonly createdPairingDeviceNames: Array<string | undefined>;
  readonly close: () => Promise<void>;
}

export interface FakeBackendOptions {
  readonly serverContractVersion?: string;
  readonly pairingTtlSeconds?: number;
}

function readSingleHeader(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name];
  return typeof raw === "string" ? raw : undefined;
}

function buildListOutput(agent: AgentSummary): ListAgentsOutput {
  return {
    serverTime: "2026-12-06T12:01:00Z",
    latestSeq: 5,
    projects: [
      {
        kind: "remote_repo",
        id: "repo:0123456789abcdef",
        machineCode: null,
        name: "orca-board",
        agents: [agent],
      },
    ],
  };
}

function createInitialDevices(): Map<string, DeviceSummary> {
  return new Map<string, DeviceSummary>([
    [TEST_DEVICE_ID_1, { id: TEST_DEVICE_ID_1, name: "Work Phone", pairedAt: "2026-12-06T10:00:00Z", lastUsedAt: "2026-12-06T11:30:00Z" }],
    [TEST_DEVICE_ID_2, { id: TEST_DEVICE_ID_2, name: "Tablet", pairedAt: "2026-12-05T08:00:00Z", lastUsedAt: "2026-12-05T09:00:00Z" }],
  ]);
}

const os = implement(contract).$context<FakeBackendContext>();

function assertMatchingVersion(
  versionHeader: string | undefined,
  serverVersion: string,
  mismatchFactory: (input: {
    readonly data: {
      readonly params: { readonly clientVersion: string; readonly serverVersion: string };
      readonly retryable: false;
      readonly aiHint: "restart_cli";
    };
  }) => Error,
): void {
  if (versionHeader !== serverVersion) {
    throw mismatchFactory({
      data: {
        params: { clientVersion: versionHeader ?? "missing", serverVersion },
        retryable: false,
        aiHint: "restart_cli",
      },
    });
  }
}

function assertOwnerAuth(
  authHeader: string | undefined,
  procedure: string,
  errors: {
    readonly FORBIDDEN: (input: {
      readonly data: {
        readonly params: { readonly identity: "role"; readonly procedure: string };
        readonly retryable: false;
        readonly aiHint: "request_owner_action";
      };
    }) => Error;
    readonly UNAUTHORIZED: (input: {
      readonly data: {
        readonly params: Record<string, never>;
        readonly retryable: false;
        readonly aiHint: "check_credentials";
      };
    }) => Error;
  },
): void {
  if (authHeader === `Bearer ${TEST_ROLE_TOKEN}`) {
    throw errors.FORBIDDEN({
      data: { params: { identity: "role", procedure }, retryable: false, aiHint: "request_owner_action" },
    });
  }
  if (authHeader !== `Bearer ${TEST_OWNER_TOKEN}`) {
    throw errors.UNAUTHORIZED({
      data: { params: {}, retryable: false, aiHint: "check_credentials" },
    });
  }
}

function createFakeAgentsHandlers(serverVersion: string) {
  return {
    list: os.agents.list.handler(({ context, errors }) => {
      assertMatchingVersion(context.versionHeader, serverVersion, errors.CONTRACT_VERSION_MISMATCH);
      if (context.authHeader === `Bearer ${TEST_OWNER_TOKEN}`) return buildListOutput(OWNER_AGENT);
      if (context.authHeader === `Bearer ${TEST_ROLE_TOKEN}`) return buildListOutput(ROLE_AGENT);
      throw errors.UNAUTHORIZED({
        data: { params: {}, retryable: false, aiHint: "check_credentials" },
      });
    }),
    markRead: os.agents.markRead.handler(({ input }) => ({
      agentId: input.agentId,
      readUpToTurn: input.upToTurn ?? 1,
      status: "idle" as const,
      changed: true,
    })),
  };
}

function createFakePairingHandlers(
  serverVersion: string,
  pairingTtlSeconds: number,
  createdPairingDeviceNames: Array<string | undefined>,
) {
  return {
    create: os.pairing.create.handler(({ context, input, errors }) => {
      assertMatchingVersion(context.versionHeader, serverVersion, errors.CONTRACT_VERSION_MISMATCH);
      assertOwnerAuth(context.authHeader, "pairing.create", errors);
      createdPairingDeviceNames.push(input.deviceName);
      return {
        code: TEST_ONE_TIME_CODE,
        shortCode: TEST_PAIRING_SHORT_CODE,
        expiresAt: "2026-12-06T12:03:00Z",
        ttlSeconds: pairingTtlSeconds,
        boardUrl: null,
      };
    }),
    exchange: os.pairing.exchange.handler(() => ({
      token: TEST_OWNER_TOKEN,
      tokenType: "Bearer" as const,
      identity: { kind: "owner" as const },
      device: {
        id: TEST_DEVICE_ID_1,
        name: "Work Phone",
        pairedAt: "2026-12-06T10:00:00Z",
        lastUsedAt: "2026-12-06T11:30:00Z",
      },
      expiresAt: null,
    })),
  };
}

function createFakeDeviceHandlers(serverVersion: string, devices: Map<string, DeviceSummary>) {
  return {
    list: os.devices.list.handler(({ context, errors }) => {
      assertMatchingVersion(context.versionHeader, serverVersion, errors.CONTRACT_VERSION_MISMATCH);
      assertOwnerAuth(context.authHeader, "devices.list", errors);
      return {
        serverTime: "2026-12-06T12:01:00Z",
        currentDeviceId: null,
        devices: [...devices.values()],
      };
    }),
    revoke: os.devices.revoke.handler(({ context, input, errors }) => {
      assertMatchingVersion(context.versionHeader, serverVersion, errors.CONTRACT_VERSION_MISMATCH);
      assertOwnerAuth(context.authHeader, "devices.revoke", errors);
      if (!devices.has(input.deviceId)) {
        throw errors.DEVICE_NOT_FOUND({
          data: { params: { deviceId: input.deviceId }, retryable: false, aiHint: "verify_device_id" },
        });
      }
      devices.delete(input.deviceId);
      return { deviceId: input.deviceId, revokedAt: "2026-12-06T12:02:00Z" };
    }),
  };
}

export async function startOpenApiHttpServer(
  handler: OpenAPIHandler<FakeBackendContext>,
  createdPairingDeviceNames: Array<string | undefined> = [],
): Promise<FakeBackendHandle> {
  const requests: FakeBackendRequestRecord[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const authHeader = readSingleHeader(req, AUTHORIZATION_HEADER);
    const versionHeader = readSingleHeader(req, CONTRACT_VERSION_HEADER);
    requests.push({
      method: req.method ?? "GET",
      url: req.url ?? "/",
      authorization: authHeader,
      contractVersion: versionHeader,
    });
    handler
      .handle(req, res, { prefix: "/api", context: { authHeader, versionHeader } })
      .then((result) => {
        if (!result.matched) {
          res.statusCode = 404;
          res.end("Not Found");
        }
      })
      .catch((err: unknown) => {
        res.statusCode = 500;
        res.end(err instanceof Error ? err.message : String(err));
      });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => { resolveListen(); });
  });

  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("Expected TCP address from fake backend");
  }
  const tcpAddr: AddressInfo = addr;
  const baseUrl = `http://127.0.0.1:${String(tcpAddr.port)}`;
  return {
    baseUrl,
    apiBaseUrl: `${baseUrl}/api`,
    port: tcpAddr.port,
    requests,
    createdPairingDeviceNames,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => {
          if (err !== undefined) rejectClose(err);
          else resolveClose();
        });
      }),
  };
}

function createFakeWorkGroupAndSlotHandlers() {
  const unavailable = ({ errors }: { readonly errors: { readonly BACKEND_UNAVAILABLE: (input: { readonly data: { readonly params: Record<string, never>; readonly retryable: true; readonly aiHint: "retry_with_backoff" } }) => Error } }): never => {
    throw errors.BACKEND_UNAVAILABLE({ data: { params: {}, retryable: true, aiHint: "retry_with_backoff" } });
  };
  return {
    workGroups: {
      start: os.workGroups.start.handler(unavailable), list: os.workGroups.list.handler(() => ({ workGroups: [] })),
      get: os.workGroups.get.handler(unavailable), checkDevice: os.workGroups.checkDevice.handler(unavailable),
      spawn: os.workGroups.spawn.handler(unavailable), report: os.workGroups.report.handler(unavailable),
      setQueue: os.workGroups.setQueue.handler(unavailable),
      wait: os.workGroups.wait.handler(unavailable), waitAll: os.workGroups.waitAll.handler(unavailable),
      disband: os.workGroups.disband.handler(unavailable), merge: os.workGroups.merge.handler(unavailable),
      dispatch: os.workGroups.dispatch.handler(unavailable),
      reportDispatch: os.workGroups.reportDispatch.handler(unavailable),
    },
    slots: {
      acquire: os.slots.acquire.handler(unavailable), release: os.slots.release.handler(unavailable),
      list: os.slots.list.handler(() => ({ slots: [] })),
    },
  };
}

export async function startFakeContractBackend(options?: FakeBackendOptions): Promise<FakeBackendHandle> {
  const serverVersion = options?.serverContractVersion ?? CONTRACT_VERSION;
  const pairingTtlSeconds = options?.pairingTtlSeconds ?? PAIRING_TTL_SECONDS;
  const devices = createInitialDevices();
  const createdPairingDeviceNames: Array<string | undefined> = [];
  const router = {
    agents: createFakeAgentsHandlers(serverVersion),
    events: {
      subscribe: os.events.subscribe.handler(async function* () {
        await Promise.resolve();
        yield { kind: "snapshot" as const, seq: 0, serverTime: "2026-12-06T12:01:00Z", reason: "initial" as const, projects: [] };
      }),
    },
    pairing: createFakePairingHandlers(serverVersion, pairingTtlSeconds, createdPairingDeviceNames),
    devices: createFakeDeviceHandlers(serverVersion, devices),
    ...createFakeWorkGroupAndSlotHandlers(),
  };
  return startOpenApiHttpServer(new OpenAPIHandler(router), createdPairingDeviceNames);
}
