import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fsyncFileOrDir } from "../files/atomic-fs.ts";
import { assertNotOwnerCopyInIsolatedRun, canonicalizePath } from "../paths/owner-copy.ts";

const MAX_CONCURRENCY_RETRIES = 3;

export type SettingsJsonObject = Record<string, unknown>;

interface LoadedSettingsFormat {
  readonly indent: string | number;
  readonly lineEnding: "\n" | "\r\n";
  readonly trailingNewline: boolean;
}

interface LoadedSettingsSnapshot {
  readonly targetPath: string;
  readonly exists: boolean;
  readonly mode: number;
  readonly sha256: string | null;
  readonly value: SettingsJsonObject;
  readonly format: LoadedSettingsFormat;
}

export type SettingsReadResult =
  | { readonly ok: true; readonly snapshot: LoadedSettingsSnapshot }
  | { readonly ok: false; readonly reason: "invalid_json" | "read_only" | "unreadable"; readonly detail: string };

export type SettingsUpdateResult =
  | { readonly ok: true; readonly targetPath: string; readonly changed: boolean }
  | {
      readonly ok: false;
      readonly reason: "invalid_json" | "read_only" | "unreadable" | "conflict" | "unsupported_statusline";
      readonly detail: string;
    };

function isPlainObject(value: unknown): value is SettingsJsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Keep @orca-board/contract and zod dynamically imported so host-runtime stays
// free of eager contract/zod loads during test-runner isolation setup (#257).
async function parseJsonObject(text: string): Promise<SettingsJsonObject> {
  const [{ parseJson }, { z }] = await Promise.all([
    import("@orca-board/contract"),
    import("zod"),
  ]);
  return parseJson(text, z.record(z.string(), z.unknown()));
}

export function isInvalidJsonError(err: unknown): boolean {
  return err instanceof SyntaxError || (err instanceof Error && err.name === "ZodError");
}

function sha256Hex(raw: string | Buffer): string {
  return createHash("sha256").update(raw).digest("hex");
}

function isPermissionError(err: unknown): boolean {
  if (!(err instanceof Error) || !("code" in err)) return false;
  return err.code === "EACCES" || err.code === "EPERM" || err.code === "EROFS";
}

function isMissingError(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

function resolveDanglingSymlinkTarget(settingsPath: string): string {
  let current = resolve(settingsPath);
  const seen = new Set<string>();
  while (!seen.has(current) && seen.size < 40) {
    seen.add(current);
    let isLink: boolean;
    try {
      isLink = lstatSync(current).isSymbolicLink();
    } catch (err: unknown) {
      if (isMissingError(err)) return current;
      throw err;
    }
    if (!isLink) return current;
    current = resolve(dirname(current), readlinkSync(current));
  }
  return current;
}

function resolveSymlinkRealpath(settingsPath: string): {
  readonly targetPath: string;
  readonly exists: boolean;
} {
  try {
    return { targetPath: realpathSync(settingsPath), exists: true };
  } catch (err: unknown) {
    if (isMissingError(err)) {
      return { targetPath: resolveDanglingSymlinkTarget(settingsPath), exists: false };
    }
    throw err;
  }
}

export function resolveSettingsTargetPath(settingsPath: string): {
  readonly targetPath: string;
  readonly exists: boolean;
} {
  try {
    const lstat = lstatSync(settingsPath);
    if (lstat.isSymbolicLink()) return resolveSymlinkRealpath(settingsPath);
    return { targetPath: resolve(settingsPath), exists: true };
  } catch (err: unknown) {
    if (isMissingError(err)) return { targetPath: resolve(settingsPath), exists: false };
    throw err;
  }
}

function detectJsonFormat(text: string): LoadedSettingsFormat {
  const lineEnding: "\n" | "\r\n" = text.includes("\r\n") ? "\r\n" : "\n";
  const trailingNewline = text.endsWith("\n");
  const indentMatch = /^\{\r?\n([ \t]+)\S/u.exec(text);
  const rawIndent = indentMatch?.[1];
  const indent: string | number =
    rawIndent === undefined ? 2 : rawIndent.includes("\t") ? "\t" : rawIndent.length;
  return { indent, lineEnding, trailingNewline };
}

function formatSettingsJson(value: SettingsJsonObject, format: LoadedSettingsFormat): string {
  const body = JSON.stringify(value, null, format.indent);
  const normalized = format.lineEnding === "\r\n" ? body.replaceAll("\n", "\r\n") : body;
  return format.trailingNewline ? `${normalized}${format.lineEnding}` : normalized;
}

function isWritableTarget(targetPath: string, exists: boolean): boolean {
  try {
    if (exists) {
      accessSync(targetPath, fsConstants.W_OK);
      return true;
    }
    const parent = dirname(targetPath);
    if (existsSync(parent)) accessSync(parent, fsConstants.W_OK);
    return true;
  } catch (err: unknown) {
    if (isPermissionError(err)) return false;
    throw err;
  }
}

function defaultSnapshot(targetPath: string): LoadedSettingsSnapshot {
  return {
    targetPath,
    exists: false,
    mode: 0o600,
    sha256: null,
    value: {},
    format: { indent: 2, lineEnding: "\n", trailingNewline: true },
  };
}

function toReadFailure(err: unknown): SettingsReadResult {
  const detail = err instanceof Error ? err.message : String(err);
  if (isInvalidJsonError(err)) return { ok: false, reason: "invalid_json", detail };
  return { ok: false, reason: isPermissionError(err) ? "read_only" : "unreadable", detail };
}

export async function readSettingsSnapshot(settingsPath: string): Promise<SettingsReadResult> {
  let resolved: { readonly targetPath: string; readonly exists: boolean };
  try {
    resolved = resolveSettingsTargetPath(settingsPath);
  } catch (err: unknown) {
    return toReadFailure(err);
  }
  if (!resolved.exists) return { ok: true, snapshot: defaultSnapshot(resolved.targetPath) };
  try {
    const raw = readFileSync(resolved.targetPath);
    const mode = statSync(resolved.targetPath).mode & 0o777;
    const text = raw.toString("utf8");
    const value = text.trim().length === 0 ? {} : await parseJsonObject(text);
    return {
      ok: true,
      snapshot: {
        targetPath: resolved.targetPath,
        exists: true,
        mode,
        sha256: sha256Hex(raw),
        value,
        format: detectJsonFormat(text),
      },
    };
  } catch (err: unknown) {
    return toReadFailure(err);
  }
}

function readCurrentHashOrNull(targetPath: string): string | null {
  try {
    return sha256Hex(readFileSync(targetPath));
  } catch (err: unknown) {
    if (isMissingError(err)) return null;
    throw err;
  }
}

export function writeFileAtomicChecked(
  filePath: string,
  content: string,
  mode: number,
  expectedSha256?: string | null,
): "ok" | "conflict" {
  assertNotOwnerCopyInIsolatedRun({ files: [canonicalizePath(filePath), filePath] });
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.orca-tmp-${String(process.pid)}-${randomBytes(4).toString("hex")}.tmp`);
  try {
    writeFileSync(tmpPath, content, { encoding: "utf8", mode });
    fsyncFileOrDir(tmpPath, false);
    chmodSync(tmpPath, mode);
    if (expectedSha256 !== undefined && readCurrentHashOrNull(filePath) !== expectedSha256) {
      rmSync(tmpPath, { force: true });
      return "conflict";
    }
    renameSync(tmpPath, filePath);
    fsyncFileOrDir(dir, true);
    return "ok";
  } catch (err: unknown) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

export type SettingsTransformDecision =
  | { readonly kind: "skip" }
  | { readonly kind: "unsupported"; readonly detail: string }
  | { readonly kind: "write"; readonly nextValue: SettingsJsonObject };

async function attemptSettingsWrite(
  settingsPath: string,
  transform: (current: SettingsJsonObject) => SettingsTransformDecision,
): Promise<SettingsUpdateResult | "retry"> {
  const readRes = await readSettingsSnapshot(settingsPath);
  if (!readRes.ok) return readRes;
  const { snapshot } = readRes;
  const decision = transform(snapshot.value);
  if (decision.kind === "skip") return { ok: true, targetPath: snapshot.targetPath, changed: false };
  if (decision.kind === "unsupported") return { ok: false, reason: "unsupported_statusline", detail: decision.detail };
  if (!isWritableTarget(snapshot.targetPath, snapshot.exists)) {
    return { ok: false, reason: "read_only", detail: "settings target is not writable" };
  }
  const nextText = formatSettingsJson(decision.nextValue, snapshot.format);
  try {
    const status = writeFileAtomicChecked(snapshot.targetPath, nextText, snapshot.mode, snapshot.sha256);
    return status === "ok" ? { ok: true, targetPath: snapshot.targetPath, changed: true } : "retry";
  } catch (err: unknown) {
    if (isPermissionError(err)) {
      return { ok: false, reason: "read_only", detail: err instanceof Error ? err.message : String(err) };
    }
    throw err;
  }
}

export async function updateSettingsJsonWithHashRetry(
  settingsPath: string,
  transform: (current: SettingsJsonObject) => SettingsTransformDecision,
): Promise<SettingsUpdateResult> {
  for (let attempt = 0; attempt < MAX_CONCURRENCY_RETRIES; attempt += 1) {
    const res = await attemptSettingsWrite(settingsPath, transform);
    if (res !== "retry") return res;
  }
  return {
    ok: false,
    reason: "conflict",
    detail: `settings file changed concurrently ${String(MAX_CONCURRENCY_RETRIES)} times`,
  };
}

function stripOuterPosixQuotes(raw: string): string {
  const trimmed = raw.trim();
  const isSingle = trimmed.length >= 2 && trimmed[0] === "'" && trimmed[trimmed.length - 1] === "'";
  if (isSingle) return trimmed.slice(1, -1).replaceAll("'\\''", "'");
  const isDouble = trimmed.length >= 2 && trimmed[0] === '"' && trimmed[trimmed.length - 1] === '"';
  if (isDouble) return trimmed.slice(1, -1).replaceAll('\\"', '"').replaceAll("\\\\", "\\");
  return trimmed;
}

export function isManagedStatuslineCommand(
  command: unknown,
  managedCommand: string,
  wrapperPath: string,
): boolean {
  if (typeof command !== "string") return false;
  if (command === managedCommand) return true;
  const unquoted = stripOuterPosixQuotes(command);
  if (unquoted === wrapperPath) return true;
  return canonicalizePath(unquoted) === canonicalizePath(wrapperPath);
}

export function readExistingCommandStatusLine(
  settings: SettingsJsonObject,
):
  | { readonly kind: "absent" }
  | { readonly kind: "command"; readonly object: SettingsJsonObject; readonly command: string }
  | { readonly kind: "unsupported"; readonly detail: string } {
  if (!Object.hasOwn(settings, "statusLine") || settings["statusLine"] === undefined) {
    return { kind: "absent" };
  }
  const raw = settings["statusLine"];
  if (!isPlainObject(raw)) return { kind: "unsupported", detail: "statusLine must be an object" };
  if (raw["type"] !== "command") return { kind: "unsupported", detail: 'statusLine.type must be "command"' };
  const command = raw["command"];
  if (typeof command !== "string" || command.trim().length === 0) {
    return { kind: "unsupported", detail: "statusLine.command must be a non-empty string" };
  }
  return { kind: "command", object: raw, command };
}
