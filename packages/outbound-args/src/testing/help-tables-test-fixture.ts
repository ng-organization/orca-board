// help-tables 两份测试共用：找本机真的 git/gh（跳过替身）、跑帮助、解析 gh 的选项表。
import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, open, realpath, stat } from "node:fs/promises";
import { delimiter, join } from "node:path";

const PROBE_BYTES = 4096;
const SHIM_HINTS: Readonly<Record<"git" | "gh", readonly string[]>> = {
  git: ["check-git-push.ts", "check-git-push.mjs", "git-push-shim.sh", "ORCA_BOARD_GIT_DEPTH", "tools/install-shims.ts"],
  gh: ["check-outbound-github.ts", "check-outbound-github.mjs", "ORCA_BOARD_GH_SHIM", "tools/install-shims.ts"],
};

async function readFileHeadUtf8(filePath: string, size: number): Promise<string> {
  const fh = await open(filePath, "r");
  try {
    const buf = Buffer.alloc(Math.min(size, PROBE_BYTES));
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    await fh.close();
  }
}

async function isRealNonShimBinary(candidate: string, hints: readonly string[]): Promise<boolean> {
  try {
    const resolved = await realpath(candidate);
    const info = await stat(resolved);
    if (!info.isFile()) return false;
    await access(resolved, fsConstants.X_OK);
    if (info.size === 0) return true;
    const head = await readFileHeadUtf8(resolved, info.size);
    return !(head.startsWith("#!") && hints.some((h) => head.includes(h)));
  } catch (err: unknown) {
    if (err !== null && typeof err === "object" && "code" in err) return false;
    throw err;
  }
}

export async function resolveRealBin(name: "git" | "gh"): Promise<string> {
  const envVar = name === "gh" ? "ORCA_BOARD_REAL_GH" : "ORCA_BOARD_REAL_GIT";
  const hints = SHIM_HINTS[name];
  const explicit = process.env[envVar]?.trim();
  if (explicit !== undefined && explicit.length > 0 && (await isRealNonShimBinary(explicit, hints))) {
    return explicit;
  }
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    if (dir.length === 0) continue;
    const candidate = join(dir, name);
    if (await isRealNonShimBinary(candidate, hints)) return candidate;
  }
  throw new Error(`no real ${name} executable found (shims skipped; or point ${envVar} at one)`);
}

export function runHelpAsync(bin: string, args: readonly string[], requireSuccess = false): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      bin,
      args,
      { encoding: "utf8", timeout: 4000, env: { ...process.env, FILTER_BRANCH_SQUELCH_WARNING: "1" } },
      (err, stdout, stderr) => {
        const combined = `${stdout}\n${stderr}`;
        if (requireSuccess && err !== null) {
          rejectPromise(new Error(`${bin} ${args.join(" ")} failed: ${err.message}\n${combined}`));
          return;
        }
        resolvePromise(combined);
      },
    );
    child.stdin?.end();
  });
}

export async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<readonly R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const worker = async (): Promise<void> => {
    while (nextIdx < items.length) {
      const idx = nextIdx;
      nextIdx += 1;
      const item = items[idx];
      if (item === undefined) break;
      results[idx] = await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

const GH_FLAG_REF_METAVAR_RE = /^--[a-z0-9][a-z0-9-]*$/u;

export function parseRealGhFlags(helpText: string): { readonly valLong: readonly string[]; readonly boolLong: readonly string[] } {
  const entries: Array<{ readonly flag: string; readonly rest: string }> = [];
  let inFlags = false;
  for (const line of helpText.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "FLAGS" || trimmed === "INHERITED FLAGS") { inFlags = true; continue; }
    if (inFlags && line.length > 0 && !line.startsWith(" ")) { inFlags = false; continue; }
    if (!inFlags || !trimmed.startsWith("-")) continue;
    const spec = trimmed.split(/\s{2,}/u)[0] ?? "";
    const m = /^(?:-[A-Za-z0-9],\s*)?(--[a-z0-9][a-z0-9-]*)(.*)$/u.exec(spec.trim());
    if (m?.[1] !== undefined) entries.push({ flag: m[1], rest: (m[2] ?? "").trim() });
  }
  const hasExplicitBool = entries.some((e) => e.rest.startsWith("[=true|false]"));
  const valLong: string[] = [];
  const boolLong: string[] = [];
  for (const { flag, rest } of entries) {
    const isBool = rest.length === 0 || rest.startsWith("[=true|false]") || (!hasExplicitBool && GH_FLAG_REF_METAVAR_RE.test(rest));
    (isBool ? boolLong : valLong).push(flag);
  }
  return { valLong, boolLong };
}
