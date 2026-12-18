// #347 验收测试（真进程）：verify:real 自己把看板前端构建好（1），verify:real -- open 不弹出桌面浏览器（2）。
// 入口当黑盒：起 `pnpm run verify:real -- …`，看退出码、打印、根路径的应答、目录，以及假的 open / xdg-open 有没有被调到。
// 安全：沙箱同 real-verify.acceptance.e2e.test.ts（临时 HOME/XDG、假服务管理器、安全带）；
// 第 2 条在 PATH 最前面再放一层只记参数的假 open / xdg-open，就算被调到也弹不出真浏览器。
// 假 opener 是被 detached 起的，入口退出时它可能还没写完记录；入口一退出，被调到的假 opener 要么还在进程表里、要么已经写完，
// 所以先等进程表里没有它，再读记录。
// 工作树里的 apps/board/dist 只读不写：跑前跑后各拍一次，必须一样。
import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { delimiter, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import {
  OWNER_PORT,
  createSandbox,
  exists,
  recordMark,
  recordsSince,
  runEntry,
  startEntry,
  type Sandbox,
} from "./real-verify.acceptance.e2e-helper.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const WORKTREE_BOARD_DIST = join(REPO_ROOT, "apps", "board", "dist");
const BOARD_ROOT_SHELL = '<div id="orca-board-root"';
const execFileAsync = promisify(execFile);

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function sandbox(): Promise<Sandbox> {
  const sb = await createSandbox();
  cleanups.push(sb.cleanup);
  return sb;
}

/** Every file under `dir` (relative path → size and mtime); empty when `dir` does not exist. */
async function fileStamps(dir: string): Promise<Record<string, string>> {
  if (!(await exists(dir))) return {};
  const out: Record<string, string> = {};
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    const info = await stat(full);
    out[full.slice(dir.length + 1)] = `${String(info.size)}@${String(info.mtimeMs)}`;
  }
  return out;
}

/** Contents of every `index.html` under `dir` (any depth). */
async function indexHtmlFilesUnder(dir: string): Promise<string[]> {
  if (!(await exists(dir))) return [];
  const out: string[] = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && entry.name === "index.html") {
      out.push(await readFile(join(entry.parentPath, entry.name), "utf8"));
    }
  }
  return out;
}

interface FakeOpeners {
  readonly dir: string;
  readonly recordFile: string;
}

/** Fake `open` and `xdg-open` that only append their name and arguments to a record file, then fail. */
async function writeFakeOpeners(sb: Sandbox): Promise<FakeOpeners> {
  const dir = join(sb.root, "fake-openers");
  const recordFile = join(sb.root, "fake-openers.log");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const script = `#!/bin/sh\nprintf '%s %s\\n' "$(basename "$0")" "$*" >> '${recordFile.replaceAll("'", "'\\''")}'\nexit 1\n`;
  for (const name of ["open", "xdg-open"]) {
    await writeFile(join(dir, name), script, { encoding: "utf8", mode: 0o755 });
  }
  return { dir, recordFile };
}

async function fakeOpenerCalls(fakes: FakeOpeners): Promise<string[]> {
  if (!(await exists(fakes.recordFile))) return [];
  return (await readFile(fakes.recordFile, "utf8")).split("\n").filter((line) => line.length > 0);
}

/** Whether any process started from the fake opener dir is still running (it writes its record before it exits). */
async function fakeOpenerRunning(fakes: FakeOpeners): Promise<boolean> {
  const { stdout } = await execFileAsync("ps", ["ax", "-o", "args="]);
  return stdout.split("\n").some((line) => line.includes(`${fakes.dir}${sep}`));
}

function withPathFirst(sb: Sandbox, dir: string): Sandbox {
  return { ...sb, env: { ...sb.env, PATH: `${dir}${delimiter}${sb.env["PATH"] ?? ""}` } };
}

it("#347 1 verify:real -- serve 自己构建看板前端：根路径 200、text/html、是看板的 HTML 根壳；产物在这份实例目录里，--clean 清掉；工作树的 apps/board/dist 不动", async () => {
  const worktreeDistBefore = await fileStamps(WORKTREE_BOARD_DIST);
  const sb = await sandbox();
  const dir = join(sb.verifyRoot, "default");
  const mark = await recordMark(sb);
  const started = await startEntry(sb, ["serve"]);
  cleanups.push(started.stop);
  expect(started.port, started.output()).not.toBeNull();
  const port = started.port ?? 0;
  expect(port).not.toBe(OWNER_PORT);

  const res = await fetch(`http://127.0.0.1:${String(port)}/`);
  const body = await res.text();
  expect(res.status, `GET / 返回 ${String(res.status)}\n${body.slice(0, 200)}\n${started.output()}`).toBe(200);
  expect(res.headers.get("content-type") ?? "").toContain("text/html");
  expect(body.toLowerCase()).toContain("<!doctype html>");
  expect(body).toContain(BOARD_ROOT_SHELL);

  const builtInInstance = await indexHtmlFilesUnder(dir);
  expect(builtInInstance.includes(body), `这份实例目录 ${dir} 里没有和 GET / 一样的构建产物 index.html`).toBe(true);

  await started.stop();
  const clean = await runEntry(sb, ["--clean"]);
  expect(clean.code, `${clean.stdout}\n${clean.stderr}`).toBe(0);
  expect(await exists(dir)).toBe(false);
  expect(await fileStamps(WORKTREE_BOARD_DIST)).toEqual(worktreeDistBefore);
  expect((await recordsSince(sb, mark)).violations).toEqual([]);
});

it("#347 2 verify:real -- open：退出码 0，打印带 #code= 的看板链接，PATH 最前面的假 open / xdg-open 一次都没被调到", async () => {
  const sb = await sandbox();
  const fakes = await writeFakeOpeners(sb);
  const sbWithFakes = withPathFirst(sb, fakes.dir);
  const mark = await recordMark(sb);
  const started = await startEntry(sbWithFakes, ["serve"]);
  cleanups.push(started.stop);
  expect(started.port, started.output()).not.toBeNull();
  const port = started.port ?? 0;
  expect(port).not.toBe(OWNER_PORT);

  const run = await runEntry(sbWithFakes, ["open"]);
  const printed = `${run.stdout}\n${run.stderr}`;
  expect(run.code, printed).toBe(0);
  const link = /https?:\/\/[^\s"'<>]+\/#code=[^\s"'<>]+/u.exec(printed)?.[0] ?? null;
  expect(link, printed).not.toBeNull();
  const target = link ?? "";
  const pointsAtInstance = target.includes(`127.0.0.1:${String(port)}/`) || /^https:\/\/[^/\s]+\.ts\.net(?::\d+)?\//u.test(target);
  expect(pointsAtInstance, `链接既不指向这份端口 127.0.0.1:${String(port)}，也不是后台给的 ts.net 看板地址：${target}`).toBe(true);

  await vi.waitFor(async () => { expect(await fakeOpenerRunning(fakes)).toBe(false); });
  expect(await fakeOpenerCalls(fakes), printed).toEqual([]);
  expect((await recordsSince(sb, mark)).violations).toEqual([]);
});
