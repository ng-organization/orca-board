import { chmodSync, writeFileSync } from "node:fs";
import type { HerdrCoreInfo } from "./herdr-types.ts";

export const DEFAULT_FAKE_HC_CORE: HerdrCoreInfo = {
  id: "local-core",
  name: "local-host",
};

export const DEFAULT_FAKE_HC_VERSION = "0.1.23";
export const DEFAULT_FAKE_HC_GENERATION = 1;

export const DEFAULT_FAKE_HC_FEATURES: readonly string[] = [
  "framed",
  "attach",
  "events",
  "resize_notifications",
];

export const DEFAULT_STATIC_FAKE_HC_METHODS: readonly string[] = [
  "hello",
  "events.subscribe",
  "terminal.list",
  "machine.list",
  "terminal.read",
];

export interface FakeHcHelloOptions {
  readonly core?: HerdrCoreInfo;
  readonly framed?: boolean;
  readonly version?: string;
  readonly generation?: number;
  readonly features?: readonly string[];
  readonly methods?: readonly string[];
}

export interface FakeHcHelloWireResult {
  readonly core: HerdrCoreInfo;
  readonly framed: boolean;
  readonly version: string;
  readonly generation: number;
  readonly features: readonly string[];
  readonly methods: readonly string[];
}

/**
 * Builds a `hello` JSON-RPC wire result matching real herdr-core (0.1.23, protocol generation 1),
 * satisfying both `HerdrHelloResultSchema` (`core`) and `FramedHelloResultSchema` (`framed`).
 */
export function fakeHcHelloWireResult(
  options: FakeHcHelloOptions = {},
): FakeHcHelloWireResult {
  return {
    core: options.core ?? DEFAULT_FAKE_HC_CORE,
    framed: options.framed === true,
    version: options.version ?? DEFAULT_FAKE_HC_VERSION,
    generation: options.generation ?? DEFAULT_FAKE_HC_GENERATION,
    features: [...(options.features ?? DEFAULT_FAKE_HC_FEATURES)],
    methods: [...(options.methods ?? DEFAULT_STATIC_FAKE_HC_METHODS)],
  };
}

export interface StaticFakeHcConnectSpec {
  readonly terminals: readonly Record<string, unknown>[];
  readonly machines?: readonly Record<string, unknown>[];
  readonly screenText?: string;
  readonly seq?: number;
  readonly hello?: FakeHcHelloOptions;
}

function escapeBidiControlChars(jsonLiteral: string): string {
  return jsonLiteral.replace(
    /[\u202a-\u202e\u2066-\u2069]/gu,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

const STATIC_FAKE_HC_RUNTIME = String.raw`
if (process.argv[2] !== "connect") {
  process.stderr.write("fake hc: connect only\n");
  process.exit(2);
}
let framed = false;
let subscribed = false;
let nextChannel = 1;
let inbox = Buffer.alloc(0);
const writeFrame = (channel, kind, payload) => {
  const header = Buffer.alloc(9);
  header.writeUInt32LE(channel >>> 0, 0);
  header.writeUInt8(kind & 0xff, 4);
  header.writeUInt32LE(payload.length >>> 0, 5);
  process.stdout.write(Buffer.concat([header, payload]));
};
const sendJson = (message) => {
  const raw = JSON.stringify({ jsonrpc: "2.0", ...message });
  if (framed) writeFrame(0, 0, Buffer.from(raw, "utf8"));
  else process.stdout.write(raw + "\n");
};
const handleRequest = (req) => {
  if (!framed && subscribed) return;
  const { id, method, params } = req;
  if (method === "hello") {
    const wantFramed = Boolean(params && params.framed === true);
    const helloLine = JSON.stringify({
      jsonrpc: "2.0",
      id,
      result: { ...HELLO_BASE, framed: wantFramed },
    });
    if (framed) writeFrame(0, 0, Buffer.from(helloLine, "utf8"));
    else process.stdout.write(helloLine + "\n");
    if (wantFramed) framed = true;
    return;
  }
  if (method === "events.subscribe") {
    subscribed = true;
    const channel = framed ? nextChannel++ : null;
    sendJson({ id, result: { seq: INITIAL_SEQ, terminals: TERMINALS, channel } });
    return;
  }
  if (Object.hasOwn(STATIC_RESULTS, method)) {
    if (id !== undefined) sendJson({ id, result: STATIC_RESULTS[method] });
    return;
  }
  if (id !== undefined) {
    sendJson({
      id,
      error: { code: -32601, message: "unknown method", data: { kind: "unknown_method" } },
    });
  }
};
process.stdin.on("data", (chunk) => {
  inbox = Buffer.concat([inbox, chunk]);
  while (!framed) {
    const nl = inbox.indexOf(10);
    if (nl < 0) return;
    const line = inbox.subarray(0, nl).toString("utf8").trim();
    inbox = inbox.subarray(nl + 1);
    if (line.length > 0) handleRequest(JSON.parse(line));
  }
  while (inbox.length >= 9) {
    const len = inbox.readUInt32LE(5);
    if (inbox.length < 9 + len) return;
    const channel = inbox.readUInt32LE(0);
    const kind = inbox.readUInt8(4);
    const payload = inbox.subarray(9, 9 + len);
    inbox = inbox.subarray(9 + len);
    if (channel === 0 && kind === 0) handleRequest(JSON.parse(payload.toString("utf8")));
    else if (kind === 2) writeFrame(channel, 2, Buffer.alloc(0));
  }
});
`;

/**
 * Generates a standalone Node script implementing a static read-only `hc connect` server
 * that speaks real herdr-core's `hello` handshake (plain and framed) and returns `-32601`
 * immediately for unsupported RPC methods instead of letting callers time out.
 */
export function buildStaticFakeHcConnectSource(
  spec: StaticFakeHcConnectSpec,
): string {
  const machines = spec.machines ?? [];
  const helloBase = fakeHcHelloWireResult(spec.hello);
  const staticResults = {
    "terminal.list": { terminals: spec.terminals, hidden_finished: 0, machines },
    "machine.list": { machines },
    "terminal.read": {
      text: spec.screenText ?? "",
      complete: true,
      how: "screen",
      why: null,
    },
  };
  const header = [
    "#!/usr/bin/env node",
    `const HELLO_BASE = ${escapeBidiControlChars(JSON.stringify(helloBase))};`,
    `const INITIAL_SEQ = ${String(spec.seq ?? 1)};`,
    `const TERMINALS = ${escapeBidiControlChars(JSON.stringify(spec.terminals))};`,
    `const STATIC_RESULTS = ${escapeBidiControlChars(JSON.stringify(staticResults))};`,
  ].join("\n");
  return `${header}\n${STATIC_FAKE_HC_RUNTIME.trim()}\n`;
}

/**
 * Writes an executable fake `hc` script built from `buildStaticFakeHcConnectSource` to `binPath`.
 */
export function writeStaticFakeHcConnectBin(
  binPath: string,
  spec: StaticFakeHcConnectSpec,
): string {
  writeFileSync(binPath, buildStaticFakeHcConnectSource(spec), {
    encoding: "utf8",
    mode: 0o755,
  });
  chmodSync(binPath, 0o755);
  return binPath;
}
