// #925 验收预写共用桩（隔离沙盒）：一次性临时 HOME + XDG + ORCA_HOME + ORCA_ISOLATED_RUN=1，PATH 只有沙盒假命令与系统目录
// （假命令在最前，真 launchctl / systemctl / tailscale / sudo 永远够不着）；回环 HTTP 发行源（只听 127.0.0.1，记下每个请求）；
// 跑 install.sh 与已装启动器的入口。假常驻服务管理器（launchctl / systemctl 同一份脚本）收到拉起命令时，直接用沙盒里
// `<install_root>/current/bin/node` 起 `<install_root>/current/app/apps/server/src/index.ts`（真后台进程，环境照 CLI 传下来的），收到停服命令就杀掉它。
// 绝不碰交办人真实目录、服务、替身或 Tailscale：ownerStamp 只读真实家目录几处默认位置的 mtime 用来比对「零写入」。
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir, userInfo } from "node:os";
import { delimiter, join, relative, resolve, sep } from "node:path";
import { resolveInstallPaths, resolveRuntimePaths, type ResolvedRuntimePaths } from "@orca-board/host-runtime";
import { INSTALL_SH, runProcess, type ProcResult } from "./install-release.e2e-helper.ts";

export type Env = Record<string, string>;
export interface Sandbox {
  readonly root: string; readonly home: string; readonly orcaHome: string; readonly fakeBin: string; readonly env: Env;
  readonly installRoot: string; readonly binDir: string; readonly shimsDir: string; readonly rt: ResolvedRuntimePaths;
  readonly callsLog: string; readonly servicePidFile: string;
}

export async function createSandbox(prefix = "orca-verify-925-"): Promise<Sandbox> {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  const [home, orcaHome, fakeBin] = [join(root, "home"), join(root, "orca-home"), join(root, "fake-bin")];
  const env: Env = {
    HOME: home, USER: "orca-verify", LOGNAME: "orca-verify", LANG: "C", LC_ALL: "C", ORCA_LANG: "en", TMPDIR: join(root, "tmp"),
    XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"), XDG_STATE_HOME: join(home, ".local", "state"), XDG_CACHE_HOME: join(home, ".cache"),
    ORCA_HOME: orcaHome, ORCA_ISOLATED_RUN: "1", PATH: [fakeBin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter),
    ORCA_TAILSCALE_BIN: join(fakeBin, "tailscale"), ORCA_TAILSCALE_APP_BIN: join(fakeBin, "tailscale"),
  };
  for (const dir of [home, fakeBin, env["TMPDIR"] ?? root]) await mkdir(dir, { recursive: true });
  const paths = resolveInstallPaths({ env, homeDir: home });
  const rt = resolveRuntimePaths({ env, homeDir: home });
  return { root, home, orcaHome, fakeBin, env, installRoot: paths.installRoot, binDir: paths.binDir, shimsDir: paths.shimsDir, rt, callsLog: join(root, "calls.log"), servicePidFile: join(root, "fake-service.pid") };
}

async function writeFake(sb: Sandbox, name: string, body: string): Promise<void> {
  await writeFile(join(sb.fakeBin, name), `#!/bin/sh\nprintf '%s\\n' "${name} $*" >> '${sb.callsLog}'\n${body}\n`, { encoding: "utf8", mode: 0o755 });
}

/** launchctl / systemctl 共用的假服务管理器：只认沙盒 pid 文件，拉起的是沙盒里 current 指向那一版的真后台。 */
function fakeServiceManager(sb: Sandbox): string {
  const waitGone = `'${process.execPath}' -e 'const p=Number(process.argv[1]),t=Date.now();const w=()=>{try{process.kill(p,0)}catch{return}if(Date.now()-t<15000)setTimeout(w,20)};w()'`;
  return [
    `pidf='${sb.servicePidFile}'; enf='${sb.root}/fake-service.enabled'; inst='${sb.installRoot}'`,
    'alive() { [ -f "$pidf" ] && kill -0 "$(cat "$pidf")" 2>/dev/null; }',
    `halt() { if [ -f "$pidf" ]; then p=$(cat "$pidf"); rm -f "$pidf"; kill "$p" 2>/dev/null; ${waitGone} "$p"; fi; }`,
    `boot() { halt; nohup "$inst/current/bin/node" "$inst/current/app/apps/server/src/index.ts" >> '${sb.root}/server.log' 2>&1 < /dev/null & echo $! > "$pidf"; }`,
    'pos=""; for a in "$@"; do case "$a" in (-*) ;; (*) pos="$pos $a" ;; esac; done; set -- $pos',
    'case "$(basename "$0")" in',
    'launchctl) case "$1" in',
    '  print) case "$2" in */*/*) if alive; then printf "\\tstate = running\\n\\tpid = %s\\n" "$(cat "$pidf")"; else echo "Could not find service" >&2; exit 113; fi ;; *) echo "domain ok" ;; esac ;;',
    '  bootstrap|kickstart) boot ;;', '  bootout|remove|stop) halt ;;', '  esac ;;',
    'systemctl) case "$1" in',
    '  show) if alive; then a=active; s=running; m=$(cat "$pidf"); else a=inactive; s=dead; m=0; fi',
    '        if [ -f "$enf" ] || [ -f "$XDG_CONFIG_HOME/systemd/user/$2" ] || [ -f "$HOME/.config/systemd/user/$2" ]; then l=loaded; else l=not-found; fi',
    '        printf "LoadState=%s\\nActiveState=%s\\nSubState=%s\\nMainPID=%s\\nUnitFileState=enabled\\nExecMainStatus=0\\n" "$l" "$a" "$s" "$m" ;;',
    '  is-active) if alive; then echo active; else echo inactive; exit 3; fi ;;',
    '  enable) : > "$enf" ;;', '  start|restart|reload-or-restart|try-restart) boot ;;', '  stop|kill) halt ;;', '  disable) rm -f "$enf"; halt ;;',
    '  esac ;;',
    'esac',
  ].join("\n");
}

/** 沙盒 PATH 最前面的假命令：sudo 只记账并失败；tailscale 只答只读查询（未登录、无 serve）；hc / claude / gitleaks 答版本；launchctl / systemctl 是假服务管理器。 */
export async function seedFakeTools(sb: Sandbox): Promise<void> {
  await writeFake(sb, "sudo", "exit 1");
  await writeFake(sb, "tailscale", 'case "$*" in "status --json") echo \'{"BackendState":"Stopped"}\' ;; "serve status"*) echo "{}" ;; version*) echo 1.80.0 ;; *) exit 1 ;; esac');
  await writeFake(sb, "hc", 'echo "hc 0.1.23"');
  await writeFake(sb, "claude", 'echo "claude 1.0.0"');
  await writeFake(sb, "gitleaks", "echo 8.30.1");
  await writeFake(sb, "loginctl", 'case "$1" in show-user) echo Linger=yes ;; *) exit 0 ;; esac');
  for (const name of ["launchctl", "systemctl"]) await writeFake(sb, name, fakeServiceManager(sb));
  const resolved = await runProcess("/bin/sh", ["-c", "command -v launchctl; command -v systemctl; command -v tailscale; command -v sudo"], { env: sb.env, timeoutMs: 5_000 });
  const expected = ["launchctl", "systemctl", "tailscale", "sudo"].map((n) => join(sb.fakeBin, n)).join("\n");
  if (resolved.stdout.trim() !== expected) throw new Error(`sandbox PATH does not shadow real service tools: ${resolved.stdout}`);
}

export const calls = (sb: Sandbox): readonly string[] => (existsSync(sb.callsLog) ? readFileSync(sb.callsLog, "utf8").split("\n").filter((l) => l.length > 0) : []);

async function stopFakeService(sb: Sandbox): Promise<void> {
  const pid = existsSync(sb.servicePidFile) ? Number.parseInt(await readFile(sb.servicePidFile, "utf8"), 10) : Number.NaN;
  if (Number.isInteger(pid) && pid > 1) {
    try { process.kill(pid, "SIGKILL"); } catch (err: unknown) { if (!(err instanceof Error && "code" in err && err.code === "ESRCH")) throw err; }
  }
}

/** env 是完整环境（默认沙盒环境），不与沙盒环境合并，方便用例去掉某个变量。 */
export const runInstallSh = (sb: Sandbox, args: readonly string[], env: Env = sb.env): Promise<ProcResult> =>
  runProcess("/bin/sh", [INSTALL_SH, ...args], { env, cwd: sb.root, timeoutMs: 15_000 });
export const runOrca = (sb: Sandbox, args: readonly string[]): Promise<ProcResult> =>
  runProcess(join(sb.binDir, "orca"), args, { env: sb.env, cwd: sb.root, timeoutMs: 16_000 });
export const outputOf = (r: ProcResult): string => `${r.stdout}\n${r.stderr}`;
/** 「拒装」：脚本确实跑起来了（不是 126 / 127 打不开），以非 0 退出并说明了原因；用法 `expect(refusalOf(res), outputOf(res)).toEqual(REFUSED)`。 */
export const refusalOf = (r: ProcResult): Readonly<Record<"ran" | "refused" | "explained", boolean>> =>
  ({ ran: r.code !== 126 && r.code !== 127, refused: r.code !== 0, explained: outputOf(r).trim().length > 0 });
export const REFUSED = { ran: true, refused: true, explained: true } as const;

export interface ReleaseServer { readonly requests: string[]; readonly urlFor: (dir: string) => string; readonly close: () => Promise<void> }
/** 回环静态发行源：GET /<相对 root 的路径> 原样回文件；只听 127.0.0.1，记下每个请求的 URL（含查询串）。 */
export async function startReleaseServer(root: string): Promise<ReleaseServer> {
  const requests: string[] = [];
  const server: Server = createServer((req, res) => {
    const url = req.url ?? "/";
    requests.push(url);
    const target = resolve(root, `.${decodeURIComponent(url.split("?", 1)[0] ?? "/")}`);
    if (req.method !== "GET" || !target.startsWith(`${root}${sep}`) || !existsSync(target) || !lstatSync(target).isFile()) {
      res.writeHead(404).end("not found\n");
      return;
    }
    res.writeHead(200, { "content-type": "application/octet-stream" }).end(readFileSync(target));
  });
  const port = await new Promise<number>((done, fail) => {
    server.once("error", fail).listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") fail(new Error("release server address"));
      else done(address.port);
    });
  });
  return {
    requests,
    urlFor: (dir) => `http://127.0.0.1:${String(port)}/${relative(root, dir).split(sep).join("/")}`,
    close: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => { done(); }); }),
  };
}

/** 递归列出 root 下全部相对路径（不跟软链）。 */
export async function listTree(root: string, dir = root, out: string[] = []): Promise<string[]> {
  if (!existsSync(dir)) return out;
  for (const name of (await readdir(dir)).sort()) {
    const full = join(dir, name);
    out.push(relative(root, full));
    if ((await lstat(full)).isDirectory()) await listTree(root, full, out);
  }
  return out;
}

/** 真实家目录几处 orca 默认位置的 mtime（只读），装前装后比对，证明零写入。 */
export function ownerStamp(): readonly string[] {
  const home = userInfo().homedir;
  return [".local/bin/orca", ".local/bin/git", ".local/bin/gh", ".local/share/orca-board", ".local/share/orca-board-shims"]
    .map((rel) => join(home, rel)).map((p) => (existsSync(p) ? `${p}:${String(lstatSync(p).mtimeMs)}` : `${p}:absent`));
}

/** 替身快照装好后是只读的，删沙盒前先放开写权限。 */
export async function disposeSandbox(sb: Sandbox): Promise<void> {
  await stopFakeService(sb);
  await runProcess("chmod", ["-R", "u+rwX", sb.root], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 10_000 });
  await rm(sb.root, { recursive: true, force: true });
}
