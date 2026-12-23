import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, type networkInterfaces } from "node:os";
import { join } from "node:path";
import type { TailscaleCommandOutcome } from "@orca-board/contract";
import { vi } from "vitest";
import {
  KNOWN_HOST, answerRunning, createRecordingLogger, type ScriptedStatusProbe, type StatusAnswer,
} from "./tailscale-host-resolver-test-fixture.ts";
import { createTailscaleHostResolver, type TailscaleHostResolver, type TailscaleHostResolverOptions } from "./tailscale-host-resolver.ts";

// Fakes for the platform, the network interfaces and the clock. No subprocess is ever started: the `tailscale` files
// written below only exist so that "installed or not" can be told apart, and every command goes to a fake probe.

export const SECOND_MS = 1_000;
export const MINUTE_MS = 60 * SECOND_MS;
export const HOUR_MS = 60 * MINUTE_MS;
/** The address must have been unchanged for this long before the command line may be called on macOS. */
export const SETTLE_MS = 60 * SECOND_MS;
export const REFRESH_SECONDS = 30;
const BACKEND_PORT = 48_120;
const CACHE_FILE_NAME = "tailscale-host-cache.json";

type InterfaceTable = ReturnType<typeof networkInterfaces>;

/**
 * The two seams the resolver takes for macOS: which platform it runs on, and how it reads the interfaces.
 * Declared here (not as an object literal at the call) so this compiles before and after the options exist.
 */
interface PlatformSeams {
  readonly platform?: NodeJS.Platform;
  readonly readNetworkInterfaces?: () => InterfaceTable;
}

// Ranges published by Tailscale, spelled in parts so that no address appears literally in this public repo:
// IPv4, the CGNAT /10: https://tailscale.com/docs/concepts/tailscale-ip-addresses
// IPv6, a unique local /48: https://tailscale.com/docs/concepts/ip-and-dns-addresses
const CGNAT_BASE = 100 * 2 ** 24 + 64 * 2 ** 16;
const CGNAT_SIZE = 2 ** (32 - 10);
const ULA_GROUPS = [0xfd7a, 0x115c, 0xa1e0] as const;

function formatIpv4(value: number): string {
  return [24, 16, 8, 0].map((shift) => String(Math.floor(value / 2 ** shift) % 256)).join(".");
}

/** The nth address of the CGNAT /10; a negative n or one past the end lands just outside the range. */
const cgnatAddress = (n: number): string => formatIpv4(CGNAT_BASE + n);

/** An address in the /48 whose last group is shifted by `prefixShift`; 0 is Tailscale's own prefix. */
function ulaAddress(host: number, prefixShift = 0): string {
  const [first, second, third] = ULA_GROUPS;
  return `${[first, second, third + prefixShift].map((group) => group.toString(16)).join(":")}::${host.toString(16)}`;
}

export const TAILSCALE_IPV4 = cgnatAddress(70_000);
export const OTHER_TAILSCALE_IPV4 = cgnatAddress(90_001);
export const TAILSCALE_IPV6 = ulaAddress(0x1234);

/** First and last address of the IPv4 range, plus an IPv6 one: all of them are Tailscale addresses. */
export const INSIDE_RANGE_ADDRESSES: readonly string[] = [cgnatAddress(1), cgnatAddress(CGNAT_SIZE - 2), TAILSCALE_IPV6];
/** Look like Tailscale addresses, but sit just outside the published ranges. */
export const LOOKALIKE_ADDRESSES: readonly string[] = [
  cgnatAddress(-2), cgnatAddress(CGNAT_SIZE + 1), ulaAddress(0x1234, 1), ulaAddress(0x1234, -1),
];

function interfaceEntry(address: string): NonNullable<InterfaceTable[string]>[number] {
  const common = { address, mac: "00:00:00:00:00:00", internal: false } as const;
  return address.includes(":")
    ? { ...common, family: "IPv6", netmask: "ffff:ffff:ffff::", cidr: `${address}/48`, scopeid: 0 }
    : { ...common, family: "IPv4", netmask: "255.255.255.255", cidr: `${address}/32` };
}

/** Always has an ordinary Wi-Fi interface; `utun4` carries whatever addresses were set last. */
interface FakeNetwork {
  readonly read: () => InterfaceTable;
  setTunnelAddresses(addresses: readonly string[]): void;
  /** Changes an unrelated interface only (documentation range, never a Tailscale address). */
  setWifiHostNumber(host: number): void;
  readCount(): number;
}

function createFakeNetwork(initial: readonly string[]): FakeNetwork {
  let tunnel = initial;
  let wifiHost = 10;
  let reads = 0;
  return {
    read(): InterfaceTable {
      reads += 1;
      return {
        en0: [interfaceEntry(["192", "0", "2", String(wifiHost)].join("."))],
        ...(tunnel.length > 0 ? { utun4: tunnel.map(interfaceEntry) } : {}),
      };
    },
    setTunnelAddresses(addresses): void { tunnel = addresses; },
    setWifiHostNumber(host): void { wifiHost = host; },
    readCount: () => reads,
  };
}

interface RecordedCall {
  readonly command: "status" | "serve";
  /** Fake-clock ms since the resolver was started. */
  readonly atMs: number;
}

interface RecordingProbe extends ScriptedStatusProbe {
  readonly calls: readonly RecordedCall[];
  answerServeWith(outcome: TailscaleCommandOutcome): void;
  countOf(command: RecordedCall["command"]): number;
}

function createRecordingProbe(initial: StatusAnswer, elapsedMs: () => number): RecordingProbe {
  const calls: RecordedCall[] = [];
  let statusAnswer = initial;
  let serveOutcome: TailscaleCommandOutcome = { ok: true, stdout: "{}" };
  const countOf = (command: RecordedCall["command"]): number => calls.filter((call) => call.command === command).length;
  return {
    calls,
    countOf,
    runStatusProbe({ args }) {
      const command = args[0];
      calls.push({ command, atMs: elapsedMs() });
      return command === "serve" ? Promise.resolve(serveOutcome) : statusAnswer();
    },
    answerNextWith(next): void { statusAnswer = next; },
    answerServeWith(outcome): void { serveOutcome = outcome; },
    statusCallCount: () => countOf("status"),
  };
}

export const KNOWN_HOST_URL = `${["https", "://"].join("")}${KNOWN_HOST}`;

/** `tailscale serve` forwards https on the known host to the backend port, so a pairing URL can be handed out. */
export const SERVE_CONFIGURED: TailscaleCommandOutcome = {
  ok: true,
  stdout: JSON.stringify({
    TCP: { "443": { HTTPS: true } },
    Web: { [`${KNOWN_HOST}:443`]: { Handlers: { "/": { Proxy: `${["http", "://"].join("")}127.0.0.1:${String(BACKEND_PORT)}` } } } },
  }),
};

/** How the `tailscale` command is present: found in PATH, configured by full path, or missing in either way. */
export type Installation = "in_path" | "explicit_path" | "missing_in_path" | "missing_explicit_path";

export interface StartPlatformResolverOptions {
  readonly platform: NodeJS.Platform;
  readonly tunnelAddresses: readonly string[];
  readonly cachedHost?: string;
  readonly installation?: Installation;
  readonly status?: StatusAnswer;
  readonly serve?: TailscaleCommandOutcome;
}

export interface PlatformHarness {
  readonly resolver: TailscaleHostResolver;
  readonly probe: RecordingProbe;
  readonly network: FakeNetwork;
  readonly hosts: () => readonly string[];
  readonly hasCacheFile: () => boolean;
  readonly elapsedMs: () => number;
  readonly pairingUrl: () => string | null;
  readonly advanceTo: (elapsedMs: number) => Promise<void>;
}

const cleanups: Array<() => Promise<void> | void> = [];

export async function cleanUpPlatformResolvers(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()?.();
  vi.useRealTimers();
}

function buildInstallationOptions(root: string, installation: Installation): Pick<TailscaleHostResolverOptions, "bin" | "env"> {
  const binDir = join(root, "bin");
  const binFile = join(binDir, "tailscale");
  mkdirSync(binDir, { recursive: true });
  if (installation === "in_path" || installation === "explicit_path") {
    writeFileSync(binFile, "#!/bin/sh\nexit 97\n", { encoding: "utf8", mode: 0o755 });
  }
  // The app override points at nothing, so a real Tailscale.app on a developer's Mac is never picked up.
  const env = { PATH: binDir, ORCA_TAILSCALE_APP_BIN: join(root, "no-such-app", "tailscale") };
  return installation === "explicit_path" || installation === "missing_explicit_path" ? { bin: binFile, env } : { env };
}

/** Starts a resolver on the fake clock and lets everything due at 0 ms finish. */
export async function startPlatformResolver(options: StartPlatformResolverOptions): Promise<PlatformHarness> {
  const root = mkdtempSync(join(tmpdir(), "orca-ts-platform-"));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  const cacheFilePath = join(root, CACHE_FILE_NAME);
  if (options.cachedHost !== undefined) writeFileSync(cacheFilePath, JSON.stringify({ dnsName: options.cachedHost }), "utf8");
  vi.useFakeTimers();
  const startedAt = Date.now();
  const elapsedMs = (): number => Date.now() - startedAt;
  const network = createFakeNetwork(options.tunnelAddresses);
  const probe = createRecordingProbe(options.status ?? answerRunning(KNOWN_HOST), elapsedMs);
  if (options.serve !== undefined) probe.answerServeWith(options.serve);
  const resolverOptions: TailscaleHostResolverOptions & PlatformSeams = {
    ...buildInstallationOptions(root, options.installation ?? "in_path"),
    refreshSeconds: REFRESH_SECONDS, initialSettleGraceMs: 0, cacheFilePath, logger: createRecordingLogger(),
    runStatusProbe: probe.runStatusProbe, platform: options.platform, readNetworkInterfaces: network.read,
  };
  const resolver = createTailscaleHostResolver(resolverOptions);
  cleanups.push(() => resolver.stop());
  await resolver.start();
  await vi.advanceTimersByTimeAsync(0);
  return {
    resolver, probe, network, elapsedMs,
    hosts: () => [...resolver.getAllowedHosts()],
    hasCacheFile: () => existsSync(cacheFilePath),
    pairingUrl: () => resolver.getPairingBoardUrl(BACKEND_PORT),
    advanceTo: async (target) => { await vi.advanceTimersByTimeAsync(target - elapsedMs()); },
  };
}

/**
 * Changes the tunnel addresses, then steps the clock until the resolver has looked at the interfaces again (at most one
 * refresh interval). Returns when that was: "unchanged for 60 seconds" can only be counted from there.
 */
export async function changeTunnelAndWaitUntilSeen(harness: PlatformHarness, addresses: readonly string[]): Promise<number> {
  const { network, elapsedMs } = harness;
  const readsBefore = network.readCount();
  const deadline = elapsedMs() + REFRESH_SECONDS * SECOND_MS;
  network.setTunnelAddresses(addresses);
  while (network.readCount() === readsBefore && elapsedMs() < deadline) await vi.advanceTimersByTimeAsync(SECOND_MS);
  return elapsedMs();
}
