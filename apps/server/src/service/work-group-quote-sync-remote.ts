import { posix } from "node:path";
import { LOCAL_MACHINE_CODE, parseJson } from "@orca-board/contract";
import { HOME_ENV, formatRemoteDefaultPath } from "@orca-board/host-runtime";
import { z } from "zod";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrExecResult, HerdrMachineView } from "../adapters/herdr-types.ts";

const REMOTE_EXEC_TIMEOUT_SECONDS = 30;
const SNAPSHOT_SUBDIR = "hub-quote-snapshot";
const SNAPSHOT_FILENAME = "hub-owner-quote.snapshot.sqlite";
const META_FILENAME = "hub-owner-quote.meta.json";
const SHA256_OUTPUT_RE = /^([0-9a-fA-F]{64})\s/u;
const OCTAL_MODE_RE = /^[0-7]{3,4}$/u;

export type QuoteSyncClientPort = Pick<HerdrClientPort, "execOnMachine" | "listMachines"> &
  Partial<Pick<HerdrClientPort, "readFile">>;
export type QuoteSyncDispatchPort = Pick<HerdrDispatchPort, "writeFile">;

export type QuoteSyncOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export interface RemoteDeviceContext {
  readonly machineName: string;
  readonly os: "Darwin" | "Linux";
  readonly privateDir: string;
  readonly snapshotPath: string;
  readonly metaPath: string;
}

const RemoteQuoteMetaSchema = z.object({
  snapshotPath: z.string().min(1),
  snapshotSha256: z.string().regex(/^[0-9a-f]{64}$/iu),
  fileSha256: z.string().regex(/^[0-9a-f]{64}$/iu),
  lastHubHeartbeatMs: z.number(),
});
export type RemoteQuoteMeta = z.infer<typeof RemoteQuoteMetaSchema>;

export type ReadMetaResult =
  | { readonly kind: "found"; readonly meta: RemoteQuoteMeta }
  | { readonly kind: "missing_or_corrupt" }
  | { readonly kind: "error"; readonly reason: string };

export type SnapshotCheckResult =
  | { readonly kind: "verified" }
  | { readonly kind: "needs_resync" }
  | { readonly kind: "error"; readonly reason: string };

export function formatQuoteSyncError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function isInvalidMachineToken(raw: unknown): boolean {
  return typeof raw !== "string" || raw.trim().length === 0 || raw.includes("\0");
}

export function findListedRemoteMachine(
  machines: readonly HerdrMachineView[],
  requested: string,
): HerdrMachineView | undefined {
  return machines.find(
    (m) => m.name !== LOCAL_MACHINE_CODE && (m.name === requested || m.id === requested),
  );
}

export async function resolveConnectedRemoteTarget(
  client: QuoteSyncClientPort,
  requested: unknown,
): Promise<
  | { readonly ok: true; readonly machineName: string; readonly machineId: string }
  | { readonly ok: false; readonly reason: string }
> {
  if (isInvalidMachineToken(requested) || typeof requested !== "string") {
    return { ok: false, reason: "Invalid target machine identifier" };
  }
  if (requested === LOCAL_MACHINE_CODE) {
    return { ok: false, reason: "Hub local machine (m1) is never a remote quote snapshot target" };
  }
  let machines: readonly HerdrMachineView[];
  try {
    machines = await client.listMachines();
  } catch (err: unknown) {
    return { ok: false, reason: formatQuoteSyncError(err) };
  }
  const target = findListedRemoteMachine(machines, requested);
  if (target === undefined) return { ok: false, reason: `Unknown remote machine "${requested}"` };
  if (target.state !== "connected") {
    return { ok: false, reason: `Remote machine "${target.name}" is ${target.state}` };
  }
  return { ok: true, machineName: target.name, machineId: target.id };
}

export function describeExecFailure(label: string, machineName: string, res: HerdrExecResult): string {
  if (res.timed_out) return `${label} timed out on "${machineName}"`;
  const stderrText = res.stderr.toString("utf8").trim();
  const stdoutText = res.stdout.toString("utf8").trim();
  const detail = stderrText.length > 0 ? stderrText : stdoutText;
  const codeText = res.code === null || res.code === undefined ? "signal" : `code ${String(res.code)}`;
  return detail.length > 0
    ? `${label} failed on "${machineName}" (${codeText}): ${detail}`
    : `${label} failed on "${machineName}" (${codeText})`;
}

export async function runRemoteExec(
  client: QuoteSyncClientPort,
  machineName: string,
  argv: readonly string[],
): Promise<{ readonly ok: true; readonly res: HerdrExecResult } | { readonly ok: false; readonly reason: string }> {
  try {
    const res = await client.execOnMachine({ machineName, argv, timeoutSeconds: REMOTE_EXEC_TIMEOUT_SECONDS });
    if (res.timed_out) return { ok: false, reason: describeExecFailure(argv[0] ?? "exec", machineName, res) };
    return { ok: true, res };
  } catch (err: unknown) {
    return { ok: false, reason: formatQuoteSyncError(err) };
  }
}

export async function resolveRemoteContext(
  client: QuoteSyncClientPort,
  machineName: string,
): Promise<{ readonly ok: true; readonly ctx: RemoteDeviceContext } | { readonly ok: false; readonly reason: string }> {
  const homeExec = await runRemoteExec(client, machineName, ["printenv", HOME_ENV]);
  if (!homeExec.ok) return homeExec;
  if (homeExec.res.code !== 0) return { ok: false, reason: describeExecFailure("printenv HOME", machineName, homeExec.res) };
  const rawHome = homeExec.res.stdout.toString("utf8").replace(/[\r\n]+$/u, "");
  if (rawHome.length === 0 || !rawHome.startsWith("/") || rawHome.includes("\0")) {
    return { ok: false, reason: `Invalid remote HOME path on "${machineName}"` };
  }
  const homeDir = posix.resolve(rawHome);
  if (homeDir === "/") return { ok: false, reason: `Refusing root "/" as remote HOME on "${machineName}"` };
  const unameExec = await runRemoteExec(client, machineName, ["uname", "-s"]);
  if (!unameExec.ok) return unameExec;
  if (unameExec.res.code !== 0) return { ok: false, reason: describeExecFailure("uname -s", machineName, unameExec.res) };
  const osRaw = unameExec.res.stdout.toString("utf8").trim();
  if (osRaw !== "Darwin" && osRaw !== "Linux") {
    return { ok: false, reason: `Unsupported remote OS "${osRaw}" on "${machineName}"` };
  }
  const privateDir = formatRemoteDefaultPath("state", { homePrefix: homeDir, subpaths: [SNAPSHOT_SUBDIR] });
  return {
    ok: true,
    ctx: {
      machineName,
      os: osRaw,
      privateDir,
      snapshotPath: posix.join(privateDir, SNAPSHOT_FILENAME),
      metaPath: posix.join(privateDir, META_FILENAME),
    },
  };
}

async function readRemoteMode(
  client: QuoteSyncClientPort,
  ctx: RemoteDeviceContext,
  targetPath: string,
): Promise<{ readonly ok: true; readonly mode: number } | { readonly ok: false; readonly fatal: boolean; readonly reason: string }> {
  const argv = ctx.os === "Darwin" ? ["stat", "-f", "%Lp", targetPath] : ["stat", "-c", "%a", targetPath];
  const statExec = await runRemoteExec(client, ctx.machineName, argv);
  if (!statExec.ok) return { ok: false, fatal: true, reason: statExec.reason };
  if (statExec.res.code !== 0) {
    return { ok: false, fatal: false, reason: describeExecFailure("stat", ctx.machineName, statExec.res) };
  }
  const raw = statExec.res.stdout.toString("utf8").trim();
  if (!OCTAL_MODE_RE.test(raw)) {
    return { ok: false, fatal: false, reason: `Unexpected stat mode "${raw}" on "${ctx.machineName}"` };
  }
  return { ok: true, mode: Number.parseInt(raw, 8) & 0o7777 };
}

export async function verifyExpectedMode(
  client: QuoteSyncClientPort,
  ctx: RemoteDeviceContext,
  targetPath: string,
  expectedMode: number,
): Promise<QuoteSyncOutcome> {
  const inspected = await readRemoteMode(client, ctx, targetPath);
  if (!inspected.ok) return { ok: false, reason: inspected.reason };
  if (inspected.mode !== expectedMode) {
    return { ok: false, reason: `Expected mode 0${expectedMode.toString(8)} on "${ctx.machineName}", got 0${inspected.mode.toString(8)}` };
  }
  return { ok: true };
}

export async function ensurePrivateDir0700(client: QuoteSyncClientPort, ctx: RemoteDeviceContext): Promise<QuoteSyncOutcome> {
  const mk = await runRemoteExec(client, ctx.machineName, ["mkdir", "-p", "-m", "700", ctx.privateDir]);
  if (!mk.ok) return mk;
  if (mk.res.code !== 0) return { ok: false, reason: describeExecFailure("mkdir", ctx.machineName, mk.res) };
  const ch = await runRemoteExec(client, ctx.machineName, ["chmod", "700", ctx.privateDir]);
  if (!ch.ok) return ch;
  if (ch.res.code !== 0) return { ok: false, reason: describeExecFailure("chmod 700", ctx.machineName, ch.res) };
  return verifyExpectedMode(client, ctx, ctx.privateDir, 0o700);
}

export async function readRemoteSha256(
  client: QuoteSyncClientPort,
  ctx: RemoteDeviceContext,
  targetPath: string,
): Promise<{ readonly ok: true; readonly sha256: string } | { readonly ok: false; readonly fatal: boolean; readonly reason: string }> {
  const primary = ctx.os === "Darwin" ? ["shasum", "-a", "256", targetPath] : ["sha256sum", targetPath];
  const fallback = ctx.os === "Darwin" ? ["sha256sum", targetPath] : ["shasum", "-a", "256", targetPath];
  let shaExec = await runRemoteExec(client, ctx.machineName, primary);
  if (!shaExec.ok) return { ok: false, fatal: true, reason: shaExec.reason };
  if (shaExec.res.code === 127) {
    shaExec = await runRemoteExec(client, ctx.machineName, fallback);
    if (!shaExec.ok) return { ok: false, fatal: true, reason: shaExec.reason };
  }
  if (shaExec.res.code !== 0) {
    return { ok: false, fatal: false, reason: describeExecFailure("sha256", ctx.machineName, shaExec.res) };
  }
  const digest = SHA256_OUTPUT_RE.exec(shaExec.res.stdout.toString("utf8").trim())?.[1]?.toLowerCase();
  if (digest === undefined) return { ok: false, fatal: false, reason: `Malformed sha256 output on "${ctx.machineName}"` };
  return { ok: true, sha256: digest };
}

export async function readExistingMeta(client: QuoteSyncClientPort, ctx: RemoteDeviceContext): Promise<ReadMetaResult> {
  const exists = await runRemoteExec(client, ctx.machineName, ["test", "-f", ctx.metaPath]);
  if (!exists.ok) return { kind: "error", reason: exists.reason };
  if (exists.res.code === 1) return { kind: "missing_or_corrupt" };
  if (exists.res.code !== 0) return { kind: "error", reason: describeExecFailure("test -f", ctx.machineName, exists.res) };
  let rawText: string;
  if (client.readFile !== undefined) {
    try {
      rawText = (await client.readFile({ path: ctx.metaPath, on: ctx.machineName })).text;
    } catch (err: unknown) {
      return { kind: "error", reason: formatQuoteSyncError(err) };
    }
  } else {
    const catExec = await runRemoteExec(client, ctx.machineName, ["cat", ctx.metaPath]);
    if (!catExec.ok) return { kind: "error", reason: catExec.reason };
    if (catExec.res.code !== 0) return { kind: "missing_or_corrupt" };
    rawText = catExec.res.stdout.toString("utf8");
  }
  try {
    const parsed = parseJson(rawText, RemoteQuoteMetaSchema);
    return parsed.snapshotPath === ctx.snapshotPath ? { kind: "found", meta: parsed } : { kind: "missing_or_corrupt" };
  } catch (err: unknown) {
    if (err instanceof Error) return { kind: "missing_or_corrupt" };
    throw err;
  }
}

export async function inspectExistingSnapshot(
  client: QuoteSyncClientPort,
  ctx: RemoteDeviceContext,
  expectedFileSha256: string,
): Promise<SnapshotCheckResult> {
  const exists = await runRemoteExec(client, ctx.machineName, ["test", "-f", ctx.snapshotPath]);
  if (!exists.ok) return { kind: "error", reason: exists.reason };
  if (exists.res.code !== 0) return { kind: "needs_resync" };
  const modeRes = await readRemoteMode(client, ctx, ctx.snapshotPath);
  if (!modeRes.ok) return modeRes.fatal ? { kind: "error", reason: modeRes.reason } : { kind: "needs_resync" };
  if (modeRes.mode !== 0o600) return { kind: "needs_resync" };
  const shaRes = await readRemoteSha256(client, ctx, ctx.snapshotPath);
  if (!shaRes.ok) return shaRes.fatal ? { kind: "error", reason: shaRes.reason } : { kind: "needs_resync" };
  return shaRes.sha256 === expectedFileSha256.toLowerCase() ? { kind: "verified" } : { kind: "needs_resync" };
}

export async function deleteRemoteQuoteSnapshotDir(client: QuoteSyncClientPort, machineName: string): Promise<QuoteSyncOutcome> {
  const resolved = await resolveRemoteContext(client, machineName);
  if (!resolved.ok) return resolved;
  const rmExec = await runRemoteExec(client, machineName, ["rm", "-rf", "--", resolved.ctx.privateDir]);
  if (!rmExec.ok) return rmExec;
  if (rmExec.res.code !== 0) return { ok: false, reason: describeExecFailure("rm -rf", machineName, rmExec.res) };
  const verifyAbsent = await runRemoteExec(client, machineName, ["test", "-e", resolved.ctx.privateDir]);
  if (!verifyAbsent.ok) return verifyAbsent;
  if (verifyAbsent.res.code !== 1) {
    return { ok: false, reason: `Private quote directory still exists on "${machineName}" after removal` };
  }
  return { ok: true };
}
