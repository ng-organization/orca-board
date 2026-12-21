// #1111 验收预写共用桩（源码检出直装）：零拷贝克隆跑测试的这份 node（APFS clonefile / reflink，交办人真实的 node 一字不动）、文件指纹、
// 带 inode 的整树清单、写盘观察（按 inode 记账：硬链接回已有 inode 不算写；fs.watch（macOS 原生递归，Linux 每目录一个）记下全程出现过的 .tar.gz，建了又删的也算；
// 开始前迟到的旧事件不记，收尾先等迟到的事件送齐再关），
// 从当前仓库同一提交克隆一份合规的本地检出（干净、HEAD 是 origin/main 的祖先），以及让已装 orca 的打包子进程找得到 pnpm 的环境。
// 只用 Node 标准库与 @orca-board/contract 公开入口，不碰实现内部函数。
import { createHash, randomBytes } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { appendFile, chmod, copyFile, lstat, mkdir, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, join, relative } from "node:path";
import { RELEASE_PUBLIC_KEY_REPO_PATH } from "@orca-board/contract";
import { REPO_ROOT, runProcess } from "./install-release.e2e-helper.ts";

/** 测试文件载入时的进程环境（测试隔离已钉好 pnpm 的缓存与仓库位置）。 */
const LAUNCH_ENV: Readonly<Record<string, string | undefined>> = { ...process.env };
const ARCHIVE_NAME_RE = /\.(?:tar\.gz|tgz)$/u;
/** 收尾等 watch 报出结束标记的上限：收尾与升级分在两条用例里（e2e 单条 20 秒），只多等这么久。 */
const FLUSH_TIMEOUT_MS = 5_000;
/** 开始标记的放置间隔（watch 报出任一个之前一直补放）。 */
const MARK_INTERVAL_MS = 100;
const markerName = (kind: string): string => `.write-observer-${kind}-${randomBytes(6).toString("hex")}`;
/** Linux 上每个目录各挂一个非递归 watch（见 WriteObserver 说明），其余平台用系统原生的递归 watch（macOS FSEvents）。 */
const PER_DIR_WATCH = process.platform === "linux";

/** 把跑测试的这份 node 零拷贝克隆到 dest（克隆不可用时退回普通拷贝），权限 0755；返回 dest。 */
export async function cloneHostNode(dest: string): Promise<string> {
  await mkdir(dirname(dest), { recursive: true });
  await rm(dest, { force: true });
  const flag = process.platform === "darwin" ? "-c" : "--reflink=auto";
  const cloned = await runProcess("/bin/cp", [flag, process.execPath, dest], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 60_000 });
  if (cloned.code !== 0) await copyFile(process.execPath, dest);
  await chmod(dest, 0o755);
  return dest;
}

/**
 * 已装 orca 跑 `upgrade --from-checkout` 用的环境：沙盒环境 + PATH 依次为沙盒假命令、一个转到真实 pnpm 的小脚本、跑测试的这份 node、系统目录，
 * 再带上测试隔离钉好的 pnpm 缓存与仓库位置（离线装依赖不联网）。假 launchctl / systemctl 仍在 PATH 最前。
 */
export async function checkoutUpgradeEnv(sandboxEnv: Readonly<Record<string, string>>, fakeBin: string, toolDir: string): Promise<Record<string, string>> {
  const found = await runProcess("/bin/sh", ["-c", "command -v pnpm"], { env: LAUNCH_ENV, timeoutMs: 5_000 });
  const pnpm = found.stdout.trim();
  if (found.code !== 0 || pnpm.length === 0) throw new Error("pnpm not found on the test runner PATH");
  await mkdir(toolDir, { recursive: true });
  await writeFile(join(toolDir, "pnpm"), `#!/bin/sh\nexec '${pnpm}' "$@"\n`, { encoding: "utf8", mode: 0o755 });
  const pinned = Object.entries(LAUNCH_ENV).filter((kv): kv is [string, string] => /^pnpm_/iu.test(kv[0]) && kv[1] !== undefined);
  const path = [fakeBin, toolDir, dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter);
  return { ...sandboxEnv, ...Object.fromEntries(pinned), PATH: path };
}

export interface FileStamp { readonly dev: number; readonly ino: number; readonly perm: number; readonly size: number; readonly mtimeMs: number; readonly sha256: string }
export async function stampFile(filePath: string): Promise<FileStamp> {
  const info = await lstat(filePath);
  const sha256 = createHash("sha256").update(await readFile(filePath)).digest("hex");
  return { dev: info.dev, ino: info.ino, perm: info.mode & 0o7777, size: info.size, mtimeMs: info.mtimeMs, sha256 };
}
/** 指纹里「内容、权限、修改时间」那部分（inode 号另比）。 */
export const contentOf = (s: FileStamp): Omit<FileStamp, "dev" | "ino"> => ({ perm: s.perm, size: s.size, mtimeMs: s.mtimeMs, sha256: s.sha256 });
export const sameInode = (a: FileStamp, b: FileStamp): boolean => a.dev === b.dev && a.ino === b.ino;

export interface TreeEntry { readonly rel: string; readonly kind: "dir" | "file" | "symlink"; readonly perm: number; readonly size: number; readonly inode: string; readonly target: string | null }

async function entryAt(root: string, full: string): Promise<TreeEntry> {
  const info = await lstat(full);
  const kind = info.isSymbolicLink() ? "symlink" : info.isDirectory() ? "dir" : "file";
  const target = kind === "symlink" ? await readlink(full) : null;
  return { rel: relative(root, full), kind, perm: info.mode & 0o7777, size: info.size, inode: `${String(info.dev)}:${String(info.ino)}`, target };
}

/** 路径已不在（被删或被换成文件）：写盘观察里新目录建了又删很常见，按「不用看了」处理。 */
const isGone = (err: unknown): boolean => err instanceof Error && "code" in err && (err.code === "ENOENT" || err.code === "ENOTDIR");
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const namesIn = (dir: string): Promise<string[]> =>
  readdir(dir).catch((err: unknown) => {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return [];
    throw err;
  });

/** 带 inode 的整树清单（不跟软链），按相对路径排序；根目录不存在时为空。 */
export async function inodeTree(root: string): Promise<TreeEntry[]> {
  const found: TreeEntry[] = [];
  const pending = [root];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    for (const name of await namesIn(dir)) {
      const entry = await entryAt(root, join(dir, name));
      found.push(entry);
      if (entry.kind === "dir") pending.push(join(dir, name));
    }
  }
  return found.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

/**
 * 写盘观察：start 时记下各根目录已有普通文件的 inode；checkpoint 先等 watch 把迟到的事件送齐，再把新出现的 inode 按见过的最大字节数记账
 * （硬链接回已有 inode 不算新写）；fs.watch 记下全程出现过的 .tar.gz / .tgz 路径（子进程里建了又删的也能看到名字）。
 * macOS FSEvents 高负载时事件会晚几秒送达（本机负载 15 左右实测 0.8～4.4 秒，偶有 20 秒以上），两头各用空标记文件对齐（事件按发生顺序送达）：
 * watch 报出开始标记之前到的归档事件是开始前的旧事件（例如准备阶段 install.sh 下载又删掉的安装包），不记；收尾等 watch 报出结束标记再关，
 * 免得尾段的归档事件被丢掉。两处都尽力而为：等不到只告警、不判失败（Linux 上 inotify 不补发旧事件，标记几乎立刻就到）。
 * Linux 不用 Node 的 `recursive: true`：那是用户态实现，同步扫目录、每删一个条目就把全部已知路径过一遍，一次升级几万个事件能把测试进程
 * 卡住好几秒（Linux 32 核实测单次卡 7.2 秒、39,493 个事件），CI 上连同升级一起撞破单条 20 秒。这里改为每个目录一个非递归 watch
 * （inotify 本来就报条目名）：新出现的目录异步挂上 watch 再列出里面已有的条目；目录被删或移走后原路径又建起来的，重新挂上再列一遍；
 * 归档名与标记照旧逐个事件检查。
 */
export class WriteObserver {
  readonly watchErrors: string[] = [];
  private readonly roots: readonly string[];
  private readonly known = new Set<string>();
  private readonly written = new Map<string, number>();
  private readonly archiveHits = new Set<string>();
  private readonly watchers: FSWatcher[] = [];
  private readonly dirWatchers = new Map<string, FSWatcher>();
  private readonly scanning = new Set<Promise<void>>();
  private readonly markerSeen = new Map<string, () => void>();
  private readonly armedRoots = new Set<string>();
  private arming: Promise<void> = Promise.resolve();
  private stopArming = false;
  private closed = false;

  constructor(roots: readonly string[]) {
    this.roots = roots;
  }

  async start(): Promise<void> {
    this.closed = false;
    for (const root of this.roots) await (PER_DIR_WATCH ? this.startPerDir(root) : this.startRecursive(root));
    this.stopArming = false;
    this.arming = Promise.all(this.roots.map((root) => this.arm(root))).then(
      () => undefined,
      (err: unknown) => { this.watchErrors.push(`arming: ${err instanceof Error ? err.message : String(err)}`); },
    );
  }

  /** watch 报出的一个路径：开始标记报出之后出现的归档名记下来；是标记就回调。 */
  private note(root: string, full: string): void {
    if (this.armedRoots.has(root) && ARCHIVE_NAME_RE.test(full)) this.archiveHits.add(full);
    this.markerSeen.get(basename(full))?.();
  }

  /** 记下根目录里已有普通文件的 inode。 */
  private async remember(root: string): Promise<TreeEntry[]> {
    await mkdir(root, { recursive: true });
    const tree = await inodeTree(root);
    for (const entry of tree) if (entry.kind === "file") this.known.add(entry.inode);
    return tree;
  }

  /** Linux：先挂根目录再列整树，给已有的每个目录各挂一个非递归 watch。 */
  private async startPerDir(root: string): Promise<void> {
    await mkdir(root, { recursive: true });
    if (!this.watchDir(root, root)) throw new Error(`WriteObserver: ${root} vanished before it could be watched`);
    const dirs = (await this.remember(root)).filter((entry) => entry.kind === "dir");
    for (const entry of dirs) this.watchDir(root, join(root, entry.rel));
  }

  private async startRecursive(root: string): Promise<void> {
    await this.remember(root);
    const watcher = watch(root, { recursive: true }, (...[, name]) => {
      if (name !== null) this.note(root, join(root, name));
    });
    watcher.on("error", (err: Error) => { this.watchErrors.push(`${root}: ${err.message}`); });
    this.watchers.push(watcher);
  }

  /** 给一个目录挂非递归 watch（已挂或已停就跳过）；目录已不在返回 false，其他挂不上的原因照抛。 */
  private watchDir(root: string, dir: string): boolean {
    if (this.closed) return false;
    if (this.dirWatchers.has(dir)) return true;
    try {
      const watcher = watch(dir, (event, name) => { this.onDirEvent(root, dir, watcher, event, name); });
      watcher.on("error", (err: Error) => { this.watchErrors.push(`${dir}: ${err.message}`); });
      this.dirWatchers.set(dir, watcher);
      return true;
    } catch (err: unknown) {
      if (isGone(err)) return false;
      throw err;
    }
  }

  /** 新增条目（rename）若是目录，异步补挂并列出其中已有的条目。 */
  private onDirEvent(root: string, dir: string, watcher: FSWatcher, event: string, name: string | null): void {
    if (name === null || this.closed) return;
    const full = join(dir, name);
    this.note(root, full);
    if (event !== "rename") return;
    if (!this.dirWatchers.has(full)) this.track(this.discover(root, full));
    if (name === basename(dir) && this.dirWatchers.get(dir) === watcher) this.rewatch(root, dir, watcher);
  }

  /**
   * 目录自己被删或被移走时，inotify 也用目录自己的名字报 rename，原 watch 从此失效；原路径上若又建了同名目录，得重新挂上再列一遍。
   * 先挂新的再关旧的：目录其实没动（只是里面有个同名条目）时新旧共用同一个 inotify 监视，中间不留空档；路径已不在就只关旧的。
   */
  private rewatch(root: string, dir: string, stale: FSWatcher): void {
    this.dirWatchers.delete(dir);
    try {
      if (this.watchDir(root, dir)) this.track(this.listDir(root, dir));
    } catch (err: unknown) {
      this.watchErrors.push(`${dir}: ${errorText(err)}`);
    } finally {
      stale.close();
    }
  }

  private track(scan: Promise<void>): void {
    const tracked = scan.catch((err: unknown) => { this.watchErrors.push(`scan: ${errorText(err)}`); }).finally(() => { this.scanning.delete(tracked); });
    this.scanning.add(tracked);
  }

  /** watch 报出的新路径若是目录：挂上 watch，再列出里面已有的条目（先挂后列，挂之前就建好的子项也不漏）。已不在的不管。 */
  private async discover(root: string, full: string): Promise<void> {
    const info = await lstat(full).catch((err: unknown) => {
      if (isGone(err)) return null;
      throw err;
    });
    if (info?.isDirectory() === true) await this.scanDir(root, full);
  }

  private async scanDir(root: string, dir: string): Promise<void> {
    if (this.dirWatchers.has(dir) || !this.watchDir(root, dir)) return;
    await this.listDir(root, dir);
  }

  /** 列出已挂上 watch 的目录里现有的条目：逐个过归档名，子目录照样挂上再列。 */
  private async listDir(root: string, dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch((err: unknown) => {
      if (isGone(err)) return [];
      throw err;
    });
    await Promise.all(entries.map(async (entry) => {
      const child = join(dir, entry.name);
      this.note(root, child);
      if (entry.isDirectory()) await this.scanDir(root, child);
    }));
  }

  /** 每 MARK_INTERVAL_MS 放一个开始标记（watch 刚建好时最早的事件可能丢），直到 watch 报出其中一个或 checkpoint 开始；不阻塞调用方。 */
  private async arm(root: string): Promise<void> {
    const names: string[] = [];
    while (!this.armedRoots.has(root) && !this.stopArming) {
      const name = markerName("start");
      this.markerSeen.set(name, () => { this.armedRoots.add(root); });
      names.push(name);
      await writeFile(join(root, name), "");
      await new Promise<void>((done) => { setTimeout(done, MARK_INTERVAL_MS); });
    }
    await Promise.all(names.map((name) => rm(join(root, name), { force: true })));
  }

  /** 每个根目录放一个结束标记，等 watch 按序报出它（此前的事件都已送到）再删掉；最多等 FLUSH_TIMEOUT_MS。 */
  private async flush(): Promise<void> {
    await Promise.all(this.roots.map(async (root) => {
      const name = markerName("flush");
      const seen = new Promise<boolean>((done) => {
        const timer = setTimeout(() => { done(false); }, FLUSH_TIMEOUT_MS);
        this.markerSeen.set(name, () => { clearTimeout(timer); done(true); });
      });
      await writeFile(join(root, name), "");
      const delivered = await seen;
      await rm(join(root, name), { force: true });
      if (!delivered) {
        process.emitWarning(`WriteObserver: watch on ${root} did not report its flush marker within ${String(FLUSH_TIMEOUT_MS)}ms (start marker seen: ${this.armedRoots.has(root) ? "yes" : "no"}); archive events near the end may be missed`);
      } else if (!this.armedRoots.has(root)) {
        process.emitWarning(`WriteObserver: watch on ${root} never reported a start marker; archive events were not recorded`);
      }
    }));
    await new Promise<void>((done) => { setImmediate(done); });
  }

  async checkpoint(): Promise<void> {
    this.stopArming = true;
    await this.arming;
    await this.flush();
    while (this.scanning.size > 0) await Promise.all(this.scanning);
    for (const root of this.roots) {
      for (const entry of await inodeTree(root)) {
        if (entry.kind !== "file") continue;
        if (ARCHIVE_NAME_RE.test(entry.rel)) this.archiveHits.add(join(root, entry.rel));
        if (!this.known.has(entry.inode)) this.written.set(entry.inode, Math.max(this.written.get(entry.inode) ?? 0, entry.size));
      }
    }
  }

  stop(): void {
    this.stopArming = true;
    this.closed = true;
    for (const watcher of [...this.watchers.splice(0), ...this.dirWatchers.values()]) watcher.close();
    this.dirWatchers.clear();
  }

  /** 新写入的独立字节数（每个新 inode 记一次，取见过的最大长度）。 */
  get newBytes(): number {
    return [...this.written.values()].reduce((sum, n) => sum + n, 0);
  }

  get archives(): readonly string[] {
    return [...this.archiveHits].sort();
  }
}

/**
 * 合规的本地检出：从当前仓库克隆到 dest 并停在 sha，origin/main 指向它（HEAD 是其祖先），工作区干净。打包脚本运行所需的依赖借用当前仓库的
 * node_modules（软链）；仓库尚未提交发版验签公钥（交办人 release:keygen 之后才有），这里放 pinnedPem 顶替「已入库的公钥」。两者都写进
 * .git/info/exclude，不算脏。
 */
export async function cloneCheckout(dest: string, sha: string, pinnedPem: string): Promise<string> {
  const git = async (args: readonly string[]): Promise<void> => {
    const res = await runProcess("git", args, { env: LAUNCH_ENV, timeoutMs: 60_000 });
    if (res.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  };
  await git(["clone", "--quiet", "--no-checkout", REPO_ROOT, dest]);
  await git(["-C", dest, "checkout", "--quiet", "--detach", sha]);
  await git(["-C", dest, "update-ref", "refs/remotes/origin/main", sha]);
  await appendFile(join(dest, ".git", "info", "exclude"), `\nnode_modules\n/${RELEASE_PUBLIC_KEY_REPO_PATH}\n`, "utf8");
  await symlink(join(REPO_ROOT, "node_modules"), join(dest, "node_modules"));
  await writeFile(join(dest, RELEASE_PUBLIC_KEY_REPO_PATH), pinnedPem, { encoding: "utf8", flag: "wx" }).catch((err: unknown) => {
    if (err instanceof Error && "code" in err && err.code === "EEXIST") return;
    throw err;
  });
  return dest;
}
