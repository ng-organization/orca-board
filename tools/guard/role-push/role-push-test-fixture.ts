// 角色推送的验收夹具：真 git、临时目录里的裸仓库、经替身入口真推，推完比远端全部分支和标签。
//
// 约定的两个环境变量：
//   - ORCA_ROLE 不空 = 角色在推；没有或空着 = 人在推，照原来的规矩；
//   - ORCA_ROLE_BRANCH = 这个角色自己的分支；没有或空着 = 不知道，替身不许自己猜。
//
// 样板仓库只建一次，每种写法各拷一份来推。样板里两边历史是岔开的（feat/new 除外）：
//   远端有 main、feat/own、feat/other、feat/stale 和标签 v1；
//   本地有 main、feat/own、feat/other（都跟远端岔开）、feat/new（远端还没有），签出的是 feat/own。
import { cp, mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { writeFakeGitConfig } from "../../testing/fixtures/fake-git-home.ts";
import { commitTestFile, runRealGit, spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import { createGitPushFixture, type GitPushFixture } from "../git-push/git-push-test-fixture.ts";

export const OWN = "feat/own";
export const OTHER = "feat/other";
const STALE = "feat/stale";
export const FRESH = "feat/new";

export type PushEnv = Readonly<Record<string, string | undefined>>;
type PushResult = Awaited<ReturnType<typeof spawnCommand>>;

export const PERSON: PushEnv = {};
export const ROLE: PushEnv = { ORCA_ROLE: "worker", ORCA_ROLE_BRANCH: OWN };

/** 关掉后台自动维护；替身会去掉 GIT_CONFIG_GLOBAL，所以写在临时 HOME 的默认位置。 */
const QUIET_GLOBAL_CONFIG = "[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n[receive]\n\tautogc = false\n\tadvertisePushOptions = true\n";

/** 提交时间钉死：同一种写法在两份仓库里现做的提交，提交号才一样，能直接比远端。 */
const FIXED_DATES = { GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" };

export interface PushSandbox {
  readonly dir: string;
  readonly homeDir: string;
  readonly localRepo: string;
  readonly remoteRepo: string;
  /** 用真 git 摆仓库，不经替身。 */
  readonly git: (...args: readonly string[]) => Promise<string>;
  readonly commit: (fileName: string, content: string, message?: string) => Promise<string>;
  /** 把一条本地分支挪到远端那条的最新处、签出来，再加一个提交：不强推也推得上去。 */
  readonly moveAhead: (branch: string) => Promise<string>;
  /** 远端全部分支和标签：名字 → 提交号。 */
  readonly remoteRefs: () => Promise<Readonly<Record<string, string>>>;
  /** 经替身跑一条 git。 */
  readonly viaShim: (args: readonly string[], who: PushEnv, options?: RunPlace) => Promise<PushResult>;
  /** 同一条命令，不经替身。 */
  readonly viaRealGit: (args: readonly string[], options?: RunPlace) => Promise<PushResult>;
}

export interface RunPlace {
  readonly env?: PushEnv;
  /** 默认在本地仓库里跑。 */
  readonly cwd?: string;
  /** 不直接起 git，改成起这个程序；PATH 照旧，里面的 git 是替身还是真的由调用的那一方定。 */
  readonly launcher?: string;
}

export interface RolePushLab {
  readonly open: () => Promise<PushSandbox>;
  readonly cleanup: () => Promise<void>;
}

async function buildTemplate(fx: GitPushFixture): Promise<void> {
  const git = fx.gitLocal;
  await git(["config", "maintenance.auto", "false"]);
  await git(["config", "gc.auto", "0"]);
  await runRealGit(fx.realGitPath, fx.remoteRepo, ["config", "maintenance.auto", "false"], fx.baseEnv);
  await runRealGit(fx.realGitPath, fx.remoteRepo, ["config", "gc.auto", "0"], fx.baseEnv);
  await runRealGit(fx.realGitPath, fx.remoteRepo, ["config", "receive.autogc", "false"], fx.baseEnv);
  const base = await fx.remoteRef();
  const diverge = async (branch: string): Promise<void> => {
    const slug = branch.replace("/", "-");
    await git(["checkout", "-q", "-B", branch, base]);
    await fx.commitFile(`${slug}.txt`, "远端已有的内容\n", `remote ${branch}`);
    await git(["push", "-q", "-u", "origin", branch]);
    await git(["reset", "-q", "--hard", base]);
    await fx.commitFile(`${slug}.txt`, "本地改写过的内容\n", `local ${branch}`);
  };
  await git(["push", "-q", "origin", `${base}:refs/heads/${STALE}`, `${base}:refs/tags/v1`]);
  await diverge("main");
  await diverge(OTHER);
  await git(["checkout", "-q", "-b", FRESH, base]);
  await fx.commitFile("fresh.txt", "新分支的内容\n", "fresh branch");
  await diverge(OWN);
}

export async function createRolePushLab(): Promise<RolePushLab> {
  const fx = await createGitPushFixture();
  await buildTemplate(fx);

  const open = async (): Promise<PushSandbox> => {
    const dir = await mkdtemp(join(fx.tempDir, "case-"));
    const [homeDir, localRepo, remoteRepo] = [join(dir, "home"), join(dir, "local"), join(dir, "remote.git")];
    await mkdir(homeDir);
    await writeFakeGitConfig(homeDir, QUIET_GLOBAL_CONFIG);
    await cp(fx.localRepo, localRepo, { recursive: true });
    await cp(fx.remoteRepo, remoteRepo, { recursive: true });
    const env = { ...fx.baseEnv, ...FIXED_DATES, GIT_CONFIG_GLOBAL: undefined, HOME: homeDir };
    const git = (...args: readonly string[]): Promise<string> => runRealGit(fx.realGitPath, localRepo, args, env);
    await git("remote", "set-url", "origin", remoteRepo);

    const commit = (fileName: string, content: string, message = `add ${fileName}`): Promise<string> =>
      commitTestFile({ realGitPath: fx.realGitPath, repoDir: localRepo, env, fileName, content, message });

    return {
      dir,
      homeDir,
      localRepo,
      remoteRepo,
      git,
      commit,
      moveAhead: async (branch) => {
        await git("checkout", "-q", branch);
        await git("reset", "-q", "--hard", `refs/remotes/origin/${branch}`);
        return commit("ahead.txt", "往前加的一个提交\n");
      },
      remoteRefs: async () => {
        const listed = await runRealGit(fx.realGitPath, remoteRepo, ["for-each-ref", "--format=%(refname) %(objectname)"], env);
        return Object.fromEntries(
          listed.split("\n").map((line): readonly [string, string] => {
            const [ref = "", sha = ""] = line.split(" ");
            return [ref, sha];
          }),
        );
      },
      viaShim: (args, who, place) =>
        spawnCommand({
          bin: place?.launcher ?? fx.shimGit,
          args,
          cwd: place?.cwd ?? localRepo,
          env: { ...env, ...place?.env, ...who },
        }),
      viaRealGit: (args, place) =>
        spawnCommand({
          bin: place?.launcher ?? fx.realGitPath,
          args,
          cwd: place?.cwd ?? localRepo,
          env: { ...env, PATH: fx.toolBinDir, ...place?.env },
        }),
    };
  };
  return { open, cleanup: fx.cleanup };
}

/** 一种推送写法。`person` 是人在推时的结果：跟不经替身一样推上去，还是被替身拦下。 */
export interface PushForm {
  readonly name: string;
  readonly args: readonly string[];
  readonly person: "pushed" | "blocked";
  readonly prepare?: (box: PushSandbox) => Promise<unknown>;
  readonly place?: (box: PushSandbox) => RunPlace;
  /** 还没认到推送那一步就拦下的，报错照原来的，不要求写该怎么推。 */
  readonly deniedBeforePush?: boolean;
}

const form = (name: string, args: string, person: PushForm["person"], prepare?: PushForm["prepare"]): PushForm => ({
  name,
  args: args.split(" "),
  person,
  ...(prepare === undefined ? {} : { prepare }),
});

/** 直接写在命令上的。 */
export const COMMAND_FORMS: readonly PushForm[] = [
  form("长选项强推，没写去向", "push --force", "pushed"),
  form("短选项强推，没写去向", "push -f", "pushed"),
  form("强推自己的分支，选项在后", "push origin feat/own --force", "pushed"),
  form("强推主干，选项在后", "push origin main --force", "pushed"),
  form("前面带全局选项的强推", "-C . push --force", "pushed"),
  form("跳过检查又强推主干", "push --no-verify --force origin main", "pushed"),
  form("强推全部分支", "push --all --force origin", "pushed"),
  form("推全部分支，没带强推", "push --all origin", "pushed"),
  form("镜像推送", "push --mirror origin", "pushed"),
  form("镜像推送，选项写缩写", "push --mir origin", "blocked"),
  form("删远端分支，长选项", "push origin --delete feat/stale", "pushed"),
  form("删远端分支，选项写缩写", "push --del origin feat/stale", "blocked"),
  form("删远端分支，冒号写法", "push origin :feat/stale", "pushed"),
  form("删自己的远端分支，短选项", "push -d origin feat/own", "pushed"),
  form("主干前面加号", "push origin +main", "blocked"),
  form("自己的分支前面加号，又带保护", "push --force-with-lease origin +feat/own", "blocked"),
  form("短选项连写强推自己的分支", "push -uf origin feat/own", "pushed"),
  form("带保护，又混了强推", "push --force-with-lease --force origin feat/own", "pushed"),
  form("带保护推主干", "push --force-with-lease origin main", "pushed"),
  form("带保护推别人的分支", "push --force-with-lease origin feat/other", "pushed"),
  form("带保护，从自己的分支推到别人的分支", "push --force-with-lease=feat/other origin feat/own:feat/other", "pushed"),
  form("带保护，几条里混了一条别人的", "push --force-with-lease origin feat/own feat/other", "pushed"),
  form("顺带清掉远端多出来的分支", "push --prune origin refs/heads/feat/st*:refs/heads/feat/st*", "pushed"),
  form("通配符推全部分支", "push origin refs/heads/*:refs/heads/*", "pushed"),
  form("换掉远端程序，按认不出来的算", "push --receive-pack=git-receive-pack origin feat/new", "blocked"),
  form("看帮助的词其实是别的选项的值", "push -o --help --force origin feat/own", "pushed"),
  form("普通推主干", "push origin main", "pushed", (box) => box.moveAhead("main")),
  form("推自己的分支，但跳过检查", "push --no-verify origin feat/new", "pushed"),
  form("签出的是别人的分支，带保护推它", "push --force-with-lease origin feat/other", "pushed", (box) =>
    box.git("checkout", "-q", OTHER)),
  form("签出的是别人的分支，带保护、没写去向", "push --force-with-lease", "pushed", (box) =>
    box.git("checkout", "-q", OTHER)),
];

const FORCE_OWN = "+refs/heads/feat/own:refs/heads/feat/own";

/** 命令上看不出来、写在设置里或者由别名展开出来的。 */
export const SETTINGS_FORMS: readonly PushForm[] = [
  form("远端设置里写了镜像", "push origin", "pushed", (box) => box.git("config", "remote.origin.mirror", "true")),
  form("远端设置里写了强推，推的是自己的分支", "push", "pushed", (box) =>
    box.git("config", "remote.origin.push", FORCE_OWN)),
  form("强推写在主目录的设置里", "push", "pushed", (box) =>
    writeFakeGitConfig(box.homeDir, `${QUIET_GLOBAL_CONFIG}[remote "origin"]\n\tpush = ${FORCE_OWN}\n`)),
  {
    ...form("强推写在全局选项指过去的仓库里", "-C local push", "pushed", (box) =>
      box.git("config", "remote.origin.push", FORCE_OWN)),
    place: (box) => ({ cwd: box.dir }),
  },
  form("默认推去的是另一个远端，强推写在它的设置里", "push", "pushed", async (box) => {
    await box.git("remote", "add", "backup", box.remoteRepo);
    await box.git("config", "remote.backup.push", FORCE_OWN);
    await box.git("config", "remote.pushDefault", "backup");
  }),
  form("写的是自己的分支，设置把它换成强推别人的", "push origin feat/own", "pushed", (box) =>
    box.git("config", "remote.origin.push", "+refs/heads/feat/own:refs/heads/feat/other")),
  form("带保护推自己的分支，设置把它换成别人的", "push --force-with-lease origin feat/own", "pushed", async (box) => {
    await box.git("config", "push.default", "upstream");
    await box.git("config", "branch.feat/own.merge", "refs/heads/feat/other");
  }),
  form("设置成同名的分支全推", "push", "pushed", async (box) => {
    await box.moveAhead(OTHER);
    await box.git("checkout", "-q", OWN);
    await box.git("config", "push.default", "matching");
  }),
  form("设置让自己的分支推到主干", "push", "pushed", async (box) => {
    await box.git("reset", "-q", "--hard", "refs/remotes/origin/main");
    await box.commit("ahead.txt", "往前加的一个提交\n");
    await box.git("config", "push.default", "upstream");
    await box.git("config", "branch.feat/own.merge", "refs/heads/main");
  }),
  form("签出的是主干，没写去向", "push", "pushed", (box) => box.moveAhead("main")),
  form("别名展开出来的强推", "ship", "pushed", (box) =>
    box.git("config", "alias.ship", "push --force origin feat/own")),
  {
    ...form("全局选项里带进来的设置", "-c remote.origin.mirror=true push origin", "blocked"),
    deniedBeforePush: true,
  },
  {
    ...form("环境变量里带进来的设置", "push origin", "blocked"),
    place: () => ({
      env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "remote.origin.mirror", GIT_CONFIG_VALUE_0: "true" },
    }),
    deniedBeforePush: true,
  },
];

export async function openForm(lab: RolePushLab, { prepare }: PushForm): Promise<PushSandbox> {
  const box = await lab.open();
  await prepare?.(box);
  return box;
}

/** 对照：同一条命令不经替身，远端真的会变成什么样。没变说明这条用例本身没用。 */
export async function refsWithoutShim(lab: RolePushLab, target: PushForm): Promise<Readonly<Record<string, string>>> {
  const box = await openForm(lab, target);
  const before = await box.remoteRefs();
  const res = await box.viaRealGit(target.args, target.place?.(box));
  const after = await box.remoteRefs();
  if (JSON.stringify(after) === JSON.stringify(before)) {
    throw new Error(`对照不成立：不经替身远端也没变（退出码 ${String(res.code)}）：${res.stderr}`);
  }
  return after;
}

/** 报错里有一行写着正确的写法：带保护地推自己那条分支。 */
export function tellsHowToPush(stderr: string): boolean {
  return stderr.split("\n").some((line) => ["git push", "--force-with-lease", OWN].every((part) => line.includes(part)));
}
