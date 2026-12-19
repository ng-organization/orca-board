import { createHash, randomBytes } from "node:crypto";
import { posix } from "node:path";
import {
  describeExecFailure,
  ensurePrivateDir0700,
  formatQuoteSyncError,
  inspectExistingSnapshot,
  readExistingMeta,
  readRemoteSha256,
  resolveRemoteContext,
  runRemoteExec,
  verifyExpectedMode,
  type QuoteSyncClientPort,
  type QuoteSyncDispatchPort,
  type QuoteSyncOutcome,
  type RemoteDeviceContext,
  type RemoteQuoteMeta,
} from "./work-group-quote-sync-remote.ts";

const MAX_QUOTE_SNAPSHOT_CHUNK_BYTES = 8 * 1024 * 1024;

export interface PreparedSnapshotPayload {
  readonly snapshotSha256: string;
  readonly fileSha256: string;
  readonly bytes: Buffer;
}

export type IsSyncCancelled = () => boolean;

function makeTransferNonce(nowMs: number): string {
  return `${String(Math.trunc(nowMs))}-${randomBytes(6).toString("hex")}`;
}

function cancelledOutcome(
  machineName: string,
  isCancelled?: IsSyncCancelled,
): { readonly ok: false; readonly reason: string } | null {
  if (isCancelled?.() === true) {
    return { ok: false, reason: `Remote machine "${machineName}" was removed during sync` };
  }
  return null;
}

async function cleanupRemoteTempFiles(
  client: QuoteSyncClientPort,
  machineName: string,
  paths: readonly string[],
): Promise<void> {
  if (paths.length === 0) return;
  await runRemoteExec(client, machineName, ["rm", "-f", "--", ...paths]);
}

async function writeAtomicMeta0600(
  client: QuoteSyncClientPort,
  dispatch: QuoteSyncDispatchPort,
  ctx: RemoteDeviceContext,
  meta: RemoteQuoteMeta,
  nonce: string,
): Promise<QuoteSyncOutcome> {
  if (dispatch.writeFile === undefined) {
    return { ok: false, reason: "HerdrDispatchPort.writeFile is unavailable" };
  }
  const tmpMetaPath = posix.join(ctx.privateDir, `.meta.${nonce}.tmp`);
  let needsCleanup = true;
  try {
    const jsonBytes = Buffer.from(JSON.stringify(meta), "utf8");
    await dispatch.writeFile({ path: tmpMetaPath, dataBase64: jsonBytes.toString("base64"), on: ctx.machineName });
    const ch = await runRemoteExec(client, ctx.machineName, ["chmod", "600", tmpMetaPath]);
    if (!ch.ok) return ch;
    if (ch.res.code !== 0) return { ok: false, reason: describeExecFailure("chmod 600 meta", ctx.machineName, ch.res) };
    const tmpMode = await verifyExpectedMode(client, ctx, tmpMetaPath, 0o600);
    if (!tmpMode.ok) return tmpMode;
    const mv = await runRemoteExec(client, ctx.machineName, ["mv", "-f", "--", tmpMetaPath, ctx.metaPath]);
    if (!mv.ok) return mv;
    if (mv.res.code !== 0) return { ok: false, reason: describeExecFailure("mv meta", ctx.machineName, mv.res) };
    needsCleanup = false;
    return await verifyExpectedMode(client, ctx, ctx.metaPath, 0o600);
  } catch (err: unknown) {
    return { ok: false, reason: formatQuoteSyncError(err) };
  } finally {
    if (needsCleanup) await cleanupRemoteTempFiles(client, ctx.machineName, [tmpMetaPath]);
  }
}

async function writeChunksAndAssemble(
  client: QuoteSyncClientPort,
  dispatch: QuoteSyncDispatchPort,
  ctx: RemoteDeviceContext,
  bytes: Buffer,
  nonce: string,
  tmpSnapPath: string,
  tempPaths: Set<string>,
  isCancelled?: IsSyncCancelled,
): Promise<QuoteSyncOutcome> {
  if (dispatch.writeFile === undefined) {
    return { ok: false, reason: "HerdrDispatchPort.writeFile is unavailable" };
  }
  const partPaths: string[] = [];
  for (let offset = 0, idx = 0; offset < bytes.byteLength; offset += MAX_QUOTE_SNAPSHOT_CHUNK_BYTES, idx += 1) {
    const cancelled = cancelledOutcome(ctx.machineName, isCancelled);
    if (cancelled !== null) return cancelled;
    const partPath = posix.join(ctx.privateDir, `.snapshot.${nonce}.part-${String(idx).padStart(4, "0")}`);
    partPaths.push(partPath);
    tempPaths.add(partPath);
    const slice = bytes.subarray(offset, Math.min(offset + MAX_QUOTE_SNAPSHOT_CHUNK_BYTES, bytes.byteLength));
    await dispatch.writeFile({ path: partPath, dataBase64: slice.toString("base64"), on: ctx.machineName });
  }
  const cancelled = cancelledOutcome(ctx.machineName, isCancelled);
  if (cancelled !== null) return cancelled;
  tempPaths.add(tmpSnapPath);
  const assemble = await runRemoteExec(client, ctx.machineName, [
    "sh", "-c", 'umask 077 && cat -- "$@" > "$0"', tmpSnapPath, ...partPaths,
  ]);
  if (!assemble.ok) return assemble;
  if (assemble.res.code !== 0) {
    return { ok: false, reason: describeExecFailure("assemble snapshot chunks", ctx.machineName, assemble.res) };
  }
  const rmParts = await runRemoteExec(client, ctx.machineName, ["rm", "-f", "--", ...partPaths]);
  if (rmParts.ok && rmParts.res.code === 0) {
    for (const part of partPaths) tempPaths.delete(part);
  }
  return { ok: true };
}

async function stageSnapshotTempFile(
  client: QuoteSyncClientPort,
  dispatch: QuoteSyncDispatchPort,
  ctx: RemoteDeviceContext,
  bytes: Buffer,
  nonce: string,
  tempPaths: Set<string>,
  isCancelled?: IsSyncCancelled,
): Promise<{ readonly ok: true; readonly tmpSnapPath: string } | { readonly ok: false; readonly reason: string }> {
  if (dispatch.writeFile === undefined) {
    return { ok: false, reason: "HerdrDispatchPort.writeFile is unavailable" };
  }
  const tmpSnapPath = posix.join(ctx.privateDir, `.snapshot.${nonce}.tmp`);
  if (bytes.byteLength <= MAX_QUOTE_SNAPSHOT_CHUNK_BYTES) {
    const cancelled = cancelledOutcome(ctx.machineName, isCancelled);
    if (cancelled !== null) return cancelled;
    tempPaths.add(tmpSnapPath);
    await dispatch.writeFile({ path: tmpSnapPath, dataBase64: bytes.toString("base64"), on: ctx.machineName });
  } else {
    const assembled = await writeChunksAndAssemble(client, dispatch, ctx, bytes, nonce, tmpSnapPath, tempPaths, isCancelled);
    if (!assembled.ok) return assembled;
  }
  const cancelled = cancelledOutcome(ctx.machineName, isCancelled);
  if (cancelled !== null) return cancelled;
  const ch = await runRemoteExec(client, ctx.machineName, ["chmod", "600", tmpSnapPath]);
  if (!ch.ok) return ch;
  if (ch.res.code !== 0) return { ok: false, reason: describeExecFailure("chmod 600 snapshot", ctx.machineName, ch.res) };
  return { ok: true, tmpSnapPath };
}

async function verifySnapshotFile0600AndSha(
  client: QuoteSyncClientPort,
  ctx: RemoteDeviceContext,
  filePath: string,
  expectedFileSha256: string,
): Promise<QuoteSyncOutcome> {
  const modeOk = await verifyExpectedMode(client, ctx, filePath, 0o600);
  if (!modeOk.ok) return modeOk;
  const shaRes = await readRemoteSha256(client, ctx, filePath);
  if (!shaRes.ok) return { ok: false, reason: shaRes.reason };
  if (shaRes.sha256 !== expectedFileSha256.toLowerCase()) {
    return { ok: false, reason: `Remote snapshot digest mismatch on "${ctx.machineName}"` };
  }
  return { ok: true };
}

async function transferAndReplaceSnapshot(
  client: QuoteSyncClientPort,
  dispatch: QuoteSyncDispatchPort,
  ctx: RemoteDeviceContext,
  payload: PreparedSnapshotPayload,
  heartbeatMs: number,
  isCancelled?: IsSyncCancelled,
): Promise<QuoteSyncOutcome> {
  const nonce = makeTransferNonce(heartbeatMs);
  const tempPaths = new Set<string>();
  try {
    const staged = await stageSnapshotTempFile(client, dispatch, ctx, payload.bytes, nonce, tempPaths, isCancelled);
    if (!staged.ok) return staged;
    const preVerify = await verifySnapshotFile0600AndSha(client, ctx, staged.tmpSnapPath, payload.fileSha256);
    if (!preVerify.ok) return preVerify;
    const beforeMv = cancelledOutcome(ctx.machineName, isCancelled);
    if (beforeMv !== null) return beforeMv;
    const mv = await runRemoteExec(client, ctx.machineName, ["mv", "-f", "--", staged.tmpSnapPath, ctx.snapshotPath]);
    if (!mv.ok) return mv;
    if (mv.res.code !== 0) return { ok: false, reason: describeExecFailure("mv snapshot", ctx.machineName, mv.res) };
    tempPaths.delete(staged.tmpSnapPath);
    const postVerify = await verifySnapshotFile0600AndSha(client, ctx, ctx.snapshotPath, payload.fileSha256);
    if (!postVerify.ok) return postVerify;
    const beforeMeta = cancelledOutcome(ctx.machineName, isCancelled);
    if (beforeMeta !== null) return beforeMeta;
    const nextMeta: RemoteQuoteMeta = {
      snapshotPath: ctx.snapshotPath,
      snapshotSha256: payload.snapshotSha256,
      fileSha256: payload.fileSha256,
      lastHubHeartbeatMs: heartbeatMs,
    };
    return await writeAtomicMeta0600(client, dispatch, ctx, nextMeta, nonce);
  } catch (err: unknown) {
    return { ok: false, reason: formatQuoteSyncError(err) };
  } finally {
    await cleanupRemoteTempFiles(client, ctx.machineName, [...tempPaths]);
  }
}

async function tryRefreshMatchingSnapshot(
  client: QuoteSyncClientPort,
  dispatch: QuoteSyncDispatchPort,
  ctx: RemoteDeviceContext,
  payload: PreparedSnapshotPayload,
  heartbeatMs: number,
  repairCorrupt: boolean,
  isCancelled?: IsSyncCancelled,
): Promise<QuoteSyncOutcome | null> {
  const existingMeta = await readExistingMeta(client, ctx);
  const afterReadCancel = cancelledOutcome(ctx.machineName, isCancelled);
  if (afterReadCancel !== null) return afterReadCancel;
  if (existingMeta.kind === "error") return { ok: false, reason: existingMeta.reason };
  if (
    existingMeta.kind !== "found" ||
    existingMeta.meta.snapshotSha256.toLowerCase() !== payload.snapshotSha256.toLowerCase()
  ) {
    return null;
  }
  const check = await inspectExistingSnapshot(client, ctx, existingMeta.meta.fileSha256);
  if (check.kind === "error") return { ok: false, reason: check.reason };
  if (check.kind !== "verified") {
    return repairCorrupt ? null : { ok: false, reason: `Snapshot missing or corrupted on "${ctx.machineName}"` };
  }
  const beforeMeta = cancelledOutcome(ctx.machineName, isCancelled);
  if (beforeMeta !== null) return beforeMeta;
  return writeAtomicMeta0600(
    client,
    dispatch,
    ctx,
    { ...existingMeta.meta, lastHubHeartbeatMs: heartbeatMs },
    makeTransferNonce(heartbeatMs),
  );
}

async function reconcileRemoteSnapshot(
  client: QuoteSyncClientPort,
  dispatch: QuoteSyncDispatchPort,
  machineName: string,
  payload: PreparedSnapshotPayload,
  heartbeatMs: number,
  repairCorrupt: boolean,
  isCancelled?: IsSyncCancelled,
): Promise<QuoteSyncOutcome> {
  const startCancel = cancelledOutcome(machineName, isCancelled);
  if (startCancel !== null) return startCancel;
  const resolved = await resolveRemoteContext(client, machineName);
  if (!resolved.ok) return resolved;
  const dirReady = repairCorrupt
    ? await ensurePrivateDir0700(client, resolved.ctx)
    : await verifyExpectedMode(client, resolved.ctx, resolved.ctx.privateDir, 0o700);
  if (repairCorrupt && !dirReady.ok) return dirReady;
  if (dirReady.ok) {
    const refreshed = await tryRefreshMatchingSnapshot(
      client,
      dispatch,
      resolved.ctx,
      payload,
      heartbeatMs,
      repairCorrupt,
      isCancelled,
    );
    if (refreshed !== null) return refreshed;
  }
  if (!repairCorrupt) {
    const ensured = await ensurePrivateDir0700(client, resolved.ctx);
    if (!ensured.ok) return ensured;
  }
  return transferAndReplaceSnapshot(client, dispatch, resolved.ctx, payload, heartbeatMs, isCancelled);
}

export function syncSnapshotToRemoteDevice(
  client: QuoteSyncClientPort,
  dispatch: QuoteSyncDispatchPort,
  machineName: string,
  payload: PreparedSnapshotPayload,
  heartbeatMs: number,
  isCancelled?: IsSyncCancelled,
): Promise<QuoteSyncOutcome> {
  return reconcileRemoteSnapshot(client, dispatch, machineName, payload, heartbeatMs, true, isCancelled);
}

export function heartbeatOrSyncRemoteSnapshot(
  client: QuoteSyncClientPort,
  dispatch: QuoteSyncDispatchPort,
  machineName: string,
  payload: PreparedSnapshotPayload,
  heartbeatMs: number,
  isCancelled?: IsSyncCancelled,
): Promise<QuoteSyncOutcome> {
  return reconcileRemoteSnapshot(client, dispatch, machineName, payload, heartbeatMs, false, isCancelled);
}

export function prepareSnapshotBuffer(snapshotSha256: string, data: Uint8Array): PreparedSnapshotPayload {
  const bytes = Buffer.from(data);
  const fileSha256 = createHash("sha256").update(bytes).digest("hex");
  return { snapshotSha256, fileSha256, bytes };
}
