// 挡法的判断逻辑：哪些算真的、环境怎么改、调用拦不拦、收尾认不认账。只算和读写临时文件，不起进程。
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { MACOS_TAILSCALE_APP_BIN, resolveTailscaleCommand } from "@orca-board/host-runtime";
import { afterEach, beforeEach, expect, it } from "vitest";
import { guardCall, type ChildProcessMethod } from "./real-program-call.ts";
import { applyGuardToProcessEnv, guardChildEnv, type RealProgramGuardContext } from "./real-program-env.ts";
import setupRealProgramGuard, { prepareRealProgramGuard, type RealProgramGuardProjectLike } from "./real-program-guard-global-setup.ts";
import { RealProgramReporter } from "./real-program-guard-install.ts";
import { collectRealPrograms, isRealProgram, type EnvMap } from "./real-program-list.ts";
import { assertNoRealProgramTouches } from "./real-program-stand-ins.ts";

let root = "";
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), "real-program-guard-"))); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function program(...parts: readonly string[]): string {
  const file = join(root, ...parts);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "#!/bin/sh\nexit 1\n");
  chmodSync(file, 0o755);
  return file;
}

function contextFor(env: EnvMap): RealProgramGuardContext & { readonly reporter: RealProgramReporter } {
  const guard = prepareRealProgramGuard(env, root, join(root, "persistent"));
  const reporter = new RealProgramReporter(guard.standIns, () => "some.test.ts > some test");
  return { ...guard, touchDirFor: reporter.touchDirFor, reporter };
}

it("counts every tailscale on PATH, both variables and the macOS app path as real, through symlinks", () => {
  const [first, second, app] = [program("a", "tailscale"), program("b", "tailscale"), program("app", "Orca Tailscale")];
  const emptyDir = join(root, "empty");
  const list = collectRealPrograms({ PATH: [dirname(first), emptyDir, dirname(second)].join(delimiter), ORCA_TAILSCALE_APP_BIN: app }, join(root, "persistent"));
  const link = join(root, "renamed");
  symlinkSync(second, link);
  for (const file of [first, second, app, link, MACOS_TAILSCALE_APP_BIN]) expect(isRealProgram(file, list), file).toBe(true);
  expect(isRealProgram(program("own", "tailscale"), list)).toBe(false);
  expect(list.cleanDirs).toContain(emptyDir);
});

it("does not block a multi-call program just because the real tailscale is a link to it", () => {
  const multi = program("lib", "multi");
  mkdirSync(join(root, "bin"));
  symlinkSync(multi, join(root, "bin", "tailscale"));
  const list = collectRealPrograms({ PATH: join(root, "bin") }, join(root, "persistent"));
  expect(isRealProgram(join(root, "bin", "tailscale"), list)).toBe(true);
  expect(isRealProgram(multi, list)).toBe(false);
});

it("puts the stand-ins right before the first real one in the process PATH, once, and drops variables that point at it", () => {
  const real = program("real", "tailscale");
  const ctx = contextFor({ PATH: dirname(real), ORCA_TAILSCALE_BIN: real });
  const env: Record<string, string | undefined> = { PATH: ["/first", dirname(real), "/last"].join(delimiter), ORCA_TAILSCALE_BIN: real, ORCA_TAILSCALE_APP_BIN: real };
  applyGuardToProcessEnv(env, ctx);
  applyGuardToProcessEnv(env, ctx);
  const { quietDir, notFoundDir, missingAppBin } = ctx.standIns;
  expect(env).toEqual({
    PATH: ["/first", quietDir, notFoundDir, dirname(real), "/last"].join(delimiter),
    ORCA_TAILSCALE_APP_BIN: missingAppBin,
  });
});

it("still plants the stand-ins when nothing on PATH is real", () => {
  const ctx = contextFor({ PATH: "/first" });
  const env: Record<string, string | undefined> = { PATH: "/first" };
  applyGuardToProcessEnv(env, ctx);
  expect(env["PATH"]).toBe(["/first", ctx.standIns.quietDir, ctx.standIns.notFoundDir].join(delimiter));
});

it("guards a child PATH only as far as it reaches a real one", () => {
  const real = program("real", "tailscale");
  const ctx = contextFor({ PATH: dirname(real) });
  const { quietDir, notFoundDir } = ctx.standIns;
  const pathOf = (path: string | undefined): readonly string[] =>
    (guardChildEnv(path === undefined ? {} : { PATH: path }, ctx)["PATH"] ?? "").split(delimiter);
  expect(pathOf(undefined)).toEqual([quietDir, notFoundDir, "/usr/bin", "/bin"]);
  expect(pathOf("/no/tailscale/here")).toEqual(["/no/tailscale/here"]);
  expect(pathOf([quietDir, dirname(real)].join(delimiter))).toEqual([quietDir, notFoundDir, dirname(real)]);
  const own = pathOf(["/mine", dirname(real)].join(delimiter));
  expect(own).toEqual(["/mine", expect.stringContaining(ctx.standIns.touchesDir), quietDir, notFoundDir, dirname(real)]);
});

// 只装了 macOS 应用、PATH 里没有 tailscale 的电脑。产品代码的平台用参数传成 darwin。
it("app-only Mac: a child never resolves to the app, whatever variables the test passed", () => {
  const ctx = contextFor({ PATH: "/nowhere" });
  for (const app of [undefined, "", MACOS_TAILSCALE_APP_BIN]) {
    const env = guardChildEnv({ PATH: "/nowhere", ...(app === undefined ? {} : { ORCA_TAILSCALE_APP_BIN: app }) }, ctx);
    const resolved = resolveTailscaleCommand({ env, platform: "darwin" });
    expect(isRealProgram(resolved.bin, ctx.list), `ORCA_TAILSCALE_APP_BIN=${String(app)}`).toBe(false);
  }
});

it("app-only Mac: the product's own fallback to the app counts as not installed", () => {
  const ctx = contextFor({ PATH: "/nowhere" });
  const env = { PATH: "/nowhere", TAILSCALE_BE_CLI: "1" };
  expect(guardCall("execFile", [MACOS_TAILSCALE_APP_BIN, ["status"], { env }], ctx)).toMatchObject({ args: [ctx.standIns.quietBin, ["status"], {}] });
});

// 上一条要三个条件都在才放成「没装」，缺任何一个都当成测试自己去起真的。
it.each([
  { missing: "the fixed app path", bin: "other", env: { TAILSCALE_BE_CLI: "1" } },
  { missing: "the variable only the product adds", bin: "app", env: {} },
  { missing: "an unset ORCA_TAILSCALE_APP_BIN", bin: "app", env: { TAILSCALE_BE_CLI: "1", ORCA_TAILSCALE_APP_BIN: "/somewhere/else" } },
])("app-only Mac: starting a real one without $missing is blocked", ({ bin, env }) => {
  const other = program("real", "tailscale");
  const ctx = contextFor({ PATH: dirname(other) });
  const file = bin === "app" ? MACOS_TAILSCALE_APP_BIN : other;
  expect(guardCall("execFile", [file, ["status"], { env: { PATH: "/nowhere", ...env } }], ctx)).toEqual({ blockedPath: file });
});

it("the product always lands on the stand-in that reads as not installed, never on the not-found script behind it", () => {
  const real = program("real", "tailscale");
  const ctx = contextFor({ PATH: dirname(real) });
  const processEnv: Record<string, string | undefined> = { PATH: dirname(real) };
  applyGuardToProcessEnv(processEnv, ctx);
  const quietOnly = { PATH: [ctx.standIns.quietDir, dirname(real)].join(delimiter) };
  for (const env of [{}, processEnv, quietOnly]) {
    expect(resolveTailscaleCommand({ env: guardChildEnv(env, ctx) }).bin).toBe(ctx.standIns.quietBin);
  }
});

it("judges a bare tailscale by the first one its PATH reaches", () => {
  const [real, own] = [program("real", "tailscale"), program("own", "tailscale")];
  const ctx = contextFor({ PATH: dirname(real) });
  const start = (env: EnvMap): unknown => guardCall("execFile", ["tailscale", ["status"], { env }], ctx);
  expect(start({ PATH: [dirname(own), dirname(real)].join(delimiter) })).toMatchObject({ args: ["tailscale", ["status"], {}] });
  expect(start({ PATH: [ctx.standIns.quietDir, dirname(real)].join(delimiter) })).toMatchObject({ args: [ctx.standIns.quietBin, ["status"], {}] });
  expect(start({})).toMatchObject({ args: [ctx.standIns.quietBin, ["status"], {}] });
  expect(start({ PATH: dirname(real) })).toEqual({ blockedPath: real });
});

it("finds the real path inside text a shell will run", () => {
  const real = program("real", "tailscale");
  const ctx = contextFor({ PATH: dirname(real) });
  const text = `cd / && "${real}" status`;
  expect(guardCall("exec", [text], ctx)).toEqual({ blockedPath: real });
  expect(guardCall("spawn", [text, { shell: true }], ctx)).toEqual({ blockedPath: real });
  expect(guardCall("spawnSync", ["/bin/sh", ["-c", text]], ctx)).toEqual({ blockedPath: real });
  expect(guardCall("spawnSync", ["cat", [real]], ctx).blockedPath).toBeNull();
});

it.each([["env", ["A=1"]], ["/usr/bin/nohup", []], ["timeout", ["5"]]])("finds the real path handed to %s", (runner, before) => {
  const real = program("real", "tailscale");
  expect(guardCall("spawn", [runner, [...before, real, "status"]], contextFor({ PATH: dirname(real) }))).toEqual({ blockedPath: real });
});

it("a nested vitest does not take the stand-ins it inherited for real ones, and moves them ahead of its own real one", () => {
  const [outerReal, innerReal] = [program("outer", "tailscale"), program("inner", "tailscale")];
  const outer = contextFor({ PATH: dirname(outerReal) });
  const inherited: Record<string, string | undefined> = { PATH: dirname(outerReal) };
  applyGuardToProcessEnv(inherited, outer);
  const env = { PATH: [dirname(innerReal), inherited["PATH"]].join(delimiter) };
  const inner = contextFor(env);
  const { quietDir, quietBin, notFoundDir } = inner.standIns;
  expect(quietDir).toBe(outer.standIns.quietDir);
  expect(isRealProgram(quietBin, inner.list)).toBe(false);
  applyGuardToProcessEnv(env, inner);
  expect(env.PATH.split(delimiter)).toEqual([quietDir, notFoundDir, dirname(innerReal), dirname(outerReal)]);
});

it("keeps an intact persistent stand-in as it is and replaces a damaged one", () => {
  const { quietBin } = contextFor({ PATH: "/nowhere" }).standIns;
  const first = statSync(quietBin);
  contextFor({ PATH: "/nowhere" });
  expect(statSync(quietBin).ino).toBe(first.ino);
  const intact = readFileSync(quietBin, "utf8");
  for (const damage of [() => { writeFileSync(quietBin, "#!/bin/sh\n"); }, () => { chmodSync(quietBin, 0o644); }, () => { rmSync(quietBin); }]) {
    damage();
    contextFor({ PATH: "/nowhere" });
    expect({ content: readFileSync(quietBin, "utf8"), mode: statSync(quietBin).mode & 0o777 }).toEqual({ content: intact, mode: 0o755 });
  }
  expect(readdirSync(dirname(quietBin))).toEqual(["tailscale"]);
});

const CALLBACK = (): void => undefined;
it.each<{ method: ChildProcessMethod; args: readonly unknown[]; shape: readonly unknown[] }>([
  { method: "spawn", args: ["x"], shape: ["x", [], "options"] },
  { method: "spawn", args: ["x", { cwd: "/" }], shape: ["x", [], "options"] },
  { method: "execFile", args: ["x", CALLBACK], shape: ["x", [], "options", CALLBACK] },
  { method: "execFile", args: ["x", undefined, { cwd: "/" }, CALLBACK], shape: ["x", [], "options", CALLBACK] },
  { method: "execFile", args: ["x", ["a"], null, CALLBACK], shape: ["x", ["a"], "options", CALLBACK] },
  { method: "fork", args: ["x.js", ["a"], { cwd: "/" }], shape: ["x.js", ["a"], "options"] },
  { method: "exec", args: ["x", CALLBACK], shape: ["x", "options", CALLBACK] },
  { method: "execSync", args: ["x", { cwd: "/" }], shape: ["x", "options"] },
])("keeps the argument shape of $method($args)", ({ method, args, shape }) => {
  const ctx = contextFor({ PATH: "/nowhere" });
  const withEnv = args.map((arg) => (typeof arg === "object" && arg !== null && !Array.isArray(arg) ? { ...arg, env: {} } : arg));
  const call = guardCall(method, withEnv, ctx);
  if (call.blockedPath !== null) throw new Error("unexpectedly blocked");
  const guarded = call.args.map((arg) => (typeof arg === "object" && arg !== null && !Array.isArray(arg) ? "options" : arg));
  // 没给选项、环境又不用改时，选项那一格可以没有。
  expect(guarded).toEqual(guarded.includes("options") ? shape : shape.filter((part) => part !== "options"));
});

it("reports a block once in the test, and again from disk at the end of the run", () => {
  const real = program("real", "tailscale");
  const { reporter, standIns } = contextFor({ PATH: dirname(real) });
  expect(reporter.flush).not.toThrow();
  reporter.block(real);
  reporter.block(real);
  expect(reporter.flush).toThrow(real);
  expect(reporter.flush).not.toThrow();
  expect(() => { assertNoRealProgramTouches(standIns); }).toThrow(/some\.test\.ts > some test/u);
});

it("plants the recorder where a real one would be found, and fails the run at close when it was executed", async () => {
  const closers: Array<() => Promise<void>> = [];
  let recorderCalls = "";
  const before = { ...process.env };
  const key = Symbol.for("orca-board.real-program-guard.active-run");
  const outer: unknown = Reflect.get(globalThis, key);
  Reflect.deleteProperty(globalThis, key);
  try {
    const project = {
      vitest: { onClose: (fn: () => Promise<void>) => { closers.push(fn); } },
      provide: (...[, value]: Parameters<RealProgramGuardProjectLike["provide"]>) => { recorderCalls = value.standIns.recorderCalls; },
    };
    setupRealProgramGuard(project);
    setupRealProgramGuard(project);
    expect(closers).toHaveLength(1);
    expect(process.env["PATH"]?.split(delimiter)[0]).toBe(dirname(recorderCalls));
    expect(process.env["ORCA_TAILSCALE_APP_BIN"]).toBe(join(dirname(recorderCalls), "tailscale"));
    expect(existsSync(recorderCalls)).toBe(false);
    writeFileSync(recorderCalls, "ORCA_HOME=/x cwd=/y args=status --json\n");
    await expect(closers[0]?.()).rejects.toThrow(/args=status --json/u);
    expect(process.env).toEqual(before);
  } finally {
    Reflect.set(globalThis, key, outer);
  }
});
