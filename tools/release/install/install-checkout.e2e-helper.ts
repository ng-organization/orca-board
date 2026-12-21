// #1111 验收预写共用桩（源码检出直装）：零拷贝克隆跑测试的这份 node（APFS clonefile / reflink，交办人真实的 node 一字不动）、文件指纹、
// 带 inode 的整树清单、写盘观察（按 inode 记账：硬链接回已有 inode 不算写；递归 fs.watch 记下全程出现过的 .tar.gz，建了又删的也算；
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
/** 收尾等 watch 报出结束标记的上限：e2e 单条 20 秒，升级本身实测约 7～9 秒（本机负载 5～20），只多等这么久。 */
const FLUSH_TIMEOUT_MS = 5_000;
/** 开始标记的放置间隔（watch 报出任一个之前一直补放）。 */
const MARK_INTERVAL_MS = 100;
const markerName = (kind: string): string => `.write-observer-${kind}-${randomBytes(6).toString("hex")}`;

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
 * （硬链接回已有 inode 不算新写）；递归 fs.watch 记下全程出现过的 .tar.gz / .tgz 路径（子进程里建了又删的也能看到名字）。
 * macOS FSEvents 高负载时事件会晚几秒送达（本机负载 15 左右实测 0.8～4.4 秒，偶有 20 秒以上），两头各用空标记文件对齐（事件按发生顺序送达）：
 * watch 报出开始标记之前到的归档事件是开始前的旧事件（例如准备阶段 install.sh 下载又删掉的安装包），不记；收尾等 watch 报出结束标记再关，
 * 免得尾段的归档事件被丢掉。两处都尽力而为：等不到只告警、不判失败（CI 的 Linux 走 Node 用户态递归 watch，inotify 不补发旧事件，标记几乎立刻就到）。
 */
export class WriteObserver {
  readonly watchErrors: string[] = [];
  private readonly roots: readonly string[];
  private readonly known = new Set<string>();
  private readonly written = new Map<string, number>();
  private readonly archiveHits = new Set<string>();
  private readonly watchers: FSWatcher[] = [];
  private readonly markerSeen = new Map<string, () => void>();
  private readonly armedRoots = new Set<string>();
  private arming: Promise<void> = Promise.resolve();
  private stopArming = false;

  constructor(roots: readonly string[]) {
    this.roots = roots;
  }

  async start(): Promise<void> {
    for (const root of this.roots) {
      await mkdir(root, { recursive: true });
      for (const entry of await inodeTree(root)) if (entry.kind === "file") this.known.add(entry.inode);
      const watcher = watch(root, { recursive: true }, (...[, name]) => {
        if (name === null) return;
        if (this.armedRoots.has(root) && ARCHIVE_NAME_RE.test(name)) this.archiveHits.add(join(root, name));
        this.markerSeen.get(basename(name))?.();
      });
      watcher.on("error", (err: Error) => { this.watchErrors.push(`${root}: ${err.message}`); });
      this.watchers.push(watcher);
    }
    this.stopArming = false;
    this.arming = Promise.all(this.roots.map((root) => this.arm(root))).then(
      () => undefined,
      (err: unknown) => { this.watchErrors.push(`arming: ${err instanceof Error ? err.message : String(err)}`); },
    );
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
    for (const watcher of this.watchers.splice(0)) watcher.close();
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
