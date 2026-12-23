// #1234 验收预写：收尾查残留只对自己这次运行建的东西负责；证明不了是谁的只提示，自己漏的一个都不放过。
// 做法：起真的子 vitest（沙盒、起停都用 test-temp-cleanup.acceptance.e2e-helper.ts 里 #1101 那一套），只看退出码和输出，
// 不看账本放哪、什么格式、内部函数叫什么。
//
// 黑盒契约（实现照此做；S 指沙盒里的系统临时目录，短目录基址由 ORCA_SHORT_SOCKET_BASE_DIR 给）：
// 甲 报错：退出码非 0，输出里有一行含 LEAK_ERROR（现有文字，不改），自己漏的条目名都写在这同一行里。
// 乙 提示：证明不了是谁的条目，条目名（或完整路径）写在不含 LEAK_ERROR 的行里；LEAK_ERROR 那一行不许出现它。
//    只有提示、没有报错时退出码 0。「为什么认不出」的措辞不在这里锁死，由审查看。
// 丙 自己建的：测试进程直接建的、它起的 Node 子进程（含孙进程）建的、建完就被 SIGKILL 的子进程建的，不管名字里写着谁的进程号、
//    那个进程死没死；非 Node 的命令，参数里写着完整路径、起之前没有、收尾时还在的，也算。
// 丁 名字写明主人就是当前 vitest 主进程的，不在账上也照旧报错。
//
// 改之前的代码跑出来应该是：
//   标准 1 两条收尾的、标准 3「别的运行被杀」、标准 3「在自己账上」（主人还活着的那个被放过）、标准 4、标准 6「只有模板」：红。
//   标准 2 三条、标准 6「写着完整路径」、标准 3「当前进程」：绿。旧代码把没主人的全算漏，本来就红得对；留作护栏，防止改过头把自己漏的也放过。
// 标准 5（账读不了、写不进）要碰账本本身，由实现方写单测；标准 7 是改写旧单测；都不在本文件。
//
// 每组先起现场、再收尾，拆成一步一条测试（后一步接着前一步的现场），免得顶到 e2e 每条 20 秒的上限；「现场」两条现在就绿。
// 先后靠信号文件和「等进程真的退出」卡死，不靠睡固定时长。所有东西只建在沙盒里，子 vitest 各自成进程组，结束时整组收掉。
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, symlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  Scope, killGroup, lit, once, orcaEntries, probe, releaseHeld, runChild, startHeld, stateOf, strangerLeaves, tail, writeChildRoot,
  type ChildResult, type Held, type Leftovers, type Sandbox,
} from "./test-temp-cleanup.acceptance.e2e-helper.ts";

const LEAK_ERROR = "Test temp directory leak check failed";

type Said = "报错点名" | "只有提示" | "没提";

/** 输出里怎么说某个条目：报错那一行点了名、只在别的行里提到、还是根本没提。 */
function saidAbout(run: ChildResult, name: string): Said {
  const lines = run.output.split("\n").filter((line) => line.includes(name));
  if (lines.some((line) => line.includes(LEAK_ERROR))) return "报错点名";
  return lines.length > 0 ? "只有提示" : "没提";
}

const saidAll = (run: ChildResult, names: readonly string[]): Said[] => names.map((name) => saidAbout(run, name));
const failed = (run: ChildResult): boolean => run.code !== null && run.code !== 0;

/** S 和短目录基址里各一个目录、一个普通文件，名字和内容都不写主人是谁。 */
function unownedIn(sb: Sandbox): Leftovers {
  const token = randomBytes(6).toString("hex");
  return {
    dirs: [join(sb.sys, `orca-nobody-${token}-sysdir`), join(sb.shortBase, `orca-nobody-${token}-shortdir`)],
    files: [join(sb.sys, `orca-nobody-${token}-sys.lock`), join(sb.shortBase, `orca-nobody-${token}-short.lock`)],
  };
}

const pathsOf = (left: Leftovers): string[] => [...left.dirs, ...left.files];
const namesOf = (left: Leftovers): string[] => pathsOf(left).map((path) => basename(path));
const missingFrom = (left: Leftovers): string[] => pathsOf(left).filter((path) => !existsSync(path));
const stillRunning = (held: Held): boolean => held.run.child.exitCode === null && held.run.child.signalCode === null;
const HINTED_ALL: readonly Said[] = ["只有提示", "只有提示", "只有提示", "只有提示"];

describe("#1234 标准 1：两套真的同时跑，旁边冒出没写主人的目录和文件", () => {
  const scope = new Scope();
  const scene = once(async () => {
    const sb = await scope.createSandbox();
    const first = await startHeld(scope, sb, "first", false);
    const second = await startHeld(scope, sb, "second", false);
    const left = unownedIn(sb);
    await strangerLeaves(left);
    return { first, second, left };
  });
  const ended = once(async () => {
    const { first, second } = await scene();
    const secondEnd = await releaseHeld(second);
    return { second: secondEnd, first: await releaseHeld(first) };
  });
  afterAll(() => scope.dispose());

  it("#1234 标准 1 现场：两套都停在测试中途，不相干的进程在 S 和短目录基址里各建一个目录、一个文件后已经退出", async () => {
    const { first, second, left } = await scene();
    expect({ running: [stillRunning(first), stillRunning(second)], missing: missingFrom(left) }).toEqual({ running: [true, true], missing: [] });
  });

  it("#1234 标准 1：两套先后收尾，都退出码 0，并各自提示这四个条目", async () => {
    const names = namesOf((await scene()).left);
    const { first, second } = await ended();
    const seen = { second: { code: second.code, said: saidAll(second, names) }, first: { code: first.code, said: saidAll(first, names) } };
    const quiet = { code: 0, said: HINTED_ALL };
    expect(seen, `后起先收尾的那套：\n${tail(second.output)}\n先起后收尾的那套：\n${tail(first.output)}`).toEqual({ second: quiet, first: quiet });
  });
});

describe("#1234 标准 1、3：同时跑的另一套建完东西被整组 SIGKILL", () => {
  const scope = new Scope();
  const scene = once(async () => {
    const sb = await scope.createSandbox();
    const survivor = await startHeld(scope, sb, "survivor", false);
    const left = unownedIn(sb);
    const killed = await startHeld(scope, sb, "killed", false, [
      ...left.dirs.map((dir) => `  fs.mkdirSync(${lit(dir)});`), ...left.files.map((file) => `  fs.writeFileSync(${lit(file)}, "x");`),
    ]);
    killGroup(killed.run);
    return { survivor, killed, left, killedSignal: (await killed.run.closed).signal };
  });
  const ended = once(async () => releaseHeld((await scene()).survivor));
  afterAll(() => scope.dispose());

  it("#1234 标准 1 现场：被杀那套建的四样东西、它自己的运行目录和短 socket 目录都留着，另一套还停在中途", async () => {
    const { survivor, killed, left, killedSignal } = await scene();
    expect({ killedSignal, running: stillRunning(survivor), missing: missingFrom(left), own: [stateOf(killed.runDir), stateOf(killed.shortDir)] })
      .toEqual({ killedSignal: "SIGKILL", running: true, missing: [], own: ["还在", "还在"] });
  });

  it("#1234 标准 1：被杀那套在测试里建的没写主人的目录和文件，活着的这套退出码 0，只提示", async () => {
    const { left } = await scene();
    const survivor = await ended();
    expect({ code: survivor.code, said: saidAll(survivor, namesOf(left)) }, tail(survivor.output)).toEqual({ code: 0, said: HINTED_ALL });
  });

  it("#1234 标准 3：被杀那套自己的 orca-test-run-<pid>-* 和 orca-s-<pid>-*，主人已死、不在这套账上，退出码 0，只提示", async () => {
    const { killed } = await scene();
    const survivor = await ended();
    const names = [killed.runDir, killed.shortDir].map((dir) => basename(dir ?? "没报出这个目录"));
    expect({ code: survivor.code, said: saidAll(survivor, names) }, tail(survivor.output)).toEqual({ code: 0, said: ["只有提示", "只有提示"] });
  });
});

/** 子进程只拿到基址和名字开头两个分开的参数，完整路径不出现在命令里，免得被「参数里写着完整路径」那条规则代劳。 */
const NODE_LEAVES = "require('node:fs').mkdtempSync(require('node:path').join(process.argv[1], process.argv[2]));";
const NODE_LEAVES_AND_SPAWNS =
  `${NODE_LEAVES} require('node:child_process').execFileSync(process.execPath, ['-e', ${lit(NODE_LEAVES)}, process.argv[1], process.argv[3]]);`;
const NODE_LEAVES_THEN_DIES = `${NODE_LEAVES} process.kill(process.pid, 'SIGKILL');`;

/** 自己漏的各种建法各来一次，都不清；alias 是指向短目录基址的符号链接（像 macOS 上的 /tmp）。 */
function ownLeaksProbe(sb: Sandbox, alias: string, report: string): string {
  const node = (script: string, ...names: readonly string[]): string => `process.execPath, ${lit(["-e", script, sb.sys, ...names])}`;
  return probe(
    'import { spawnSync } from "node:child_process";',
    'it("p1101 leaves its own things behind", async () => {',
    `  fs.mkdtempSync(${lit(join(sb.sys, "orca-own-direct-"))});`,
    `  await fs.promises.writeFile(${lit(join(alias, "orca-own-alias.lock"))}, "x");`,
    `  execFileSync(${node(NODE_LEAVES_AND_SPAWNS, "orca-own-child-", "orca-own-grandchild-")});`,
    `  const killed = spawnSync(${node(NODE_LEAVES_THEN_DIES, "orca-own-killed-")});`,
    `  execFileSync("/bin/sh", ["-c", ${lit(`mkdir '${join(sb.sys, "orca-own-shell")}'`)}]);`,
    `  execFileSync("mkdir", [${lit(join(sb.shortBase, "orca-own-mkdir"))}]);`,
    `  fs.writeFileSync(${lit(report)}, String(killed.signal));`,
    "});",
  );
}

describe("#1234 标准 2、6：自己漏的都要报错并点名（护栏，改之前也绿）", () => {
  const scope = new Scope();
  const own = once(async () => {
    const sb = await scope.createSandbox();
    const alias = join(sb.work, "short-alias");
    await symlink(sb.shortBase, alias);
    const report = join(sb.reports, "own.txt");
    const run = await runChild(scope, sb, await writeChildRoot(sb, "own", { own: ownLeaksProbe(sb, alias, report) }));
    return { run, killedSignal: existsSync(report) ? await readFile(report, "utf8") : "小测试没跑完" };
  });
  afterAll(() => scope.dispose());

  it("#1234 标准 2：测试进程直接建的（目录；经符号链接写进短目录基址的文件）", async () => {
    const { run } = await own();
    expect({ failed: failed(run), said: saidAll(run, ["orca-own-direct-", "orca-own-alias.lock"]) }, tail(run.output))
      .toEqual({ failed: true, said: ["报错点名", "报错点名"] });
  });

  it("#1234 标准 2：测试起的 Node 子进程和孙进程建的", async () => {
    const { run } = await own();
    expect({ failed: failed(run), said: saidAll(run, ["orca-own-child-", "orca-own-grandchild-"]) }, tail(run.output))
      .toEqual({ failed: true, said: ["报错点名", "报错点名"] });
  });

  it("#1234 标准 2：Node 子进程建完马上被 SIGKILL、来不及收尾的", async () => {
    const { run, killedSignal } = await own();
    expect({ killedSignal, failed: failed(run), said: saidAbout(run, "orca-own-killed-") }, tail(run.output))
      .toEqual({ killedSignal: "SIGKILL", failed: true, said: "报错点名" });
  });

  it("#1234 标准 6：非 Node 的命令建的，参数里写着完整路径（shell 里的 mkdir、直接起 mkdir）", async () => {
    const { run } = await own();
    expect({ failed: failed(run), said: saidAll(run, ["orca-own-shell", "orca-own-mkdir"]) }, tail(run.output))
      .toEqual({ failed: true, said: ["报错点名", "报错点名"] });
  });
});

describe("#1234 标准 6：非 Node 的命令只给了模板，事后才知道名字", () => {
  const scope = new Scope();
  const mktemp = once(async () => {
    const sb = await scope.createSandbox();
    const template = join(sb.sys, "orca-template-XXXXXX");
    // 建好以后再把完整路径交给另一条命令：起那条命令之前它已经在了，不能因此算成自己建的。
    const source = probe(
      'it("p1101 mktemp", () => {',
      `  const made = execFileSync("mktemp", ["-d", ${lit(template)}], { encoding: "utf8" }).trim();`,
      '  execFileSync("ls", [made]);',
      "});",
    );
    const run = await runChild(scope, sb, await writeChildRoot(sb, "template", { template: source }));
    return { run, left: await orcaEntries(sb.sys) };
  });
  afterAll(() => scope.dispose());

  it("#1234 标准 6：mktemp 按模板建的证明不了是谁的，退出码 0，只提示", async () => {
    const { run, left } = await mktemp();
    expect(left, tail(run.output)).toEqual([expect.stringMatching(/^orca-template-\w{6}$/u)]);
    expect({ code: run.code, said: saidAll(run, left) }, tail(run.output)).toEqual({ code: 0, said: ["只有提示"] });
  });
});

describe("#1234 标准 3、4：同一次收尾里自己漏的和别人的都有", () => {
  const scope = new Scope();
  const mixed = once(async () => {
    const sb = await scope.createSandbox();
    const deadPid = await strangerLeaves({ dirs: [], files: [] });
    const deadOwner = `orca-test-run-${String(deadPid)}-mine`;
    // 本测试进程全程活着，又不是子 vitest 的主进程。
    const liveOwner = `orca-s-${String(process.pid)}-mine`;
    const held = await startHeld(scope, sb, "mixed", false, [
      `  for (const dir of ${lit([join(sb.sys, "orca-own-plain"), join(sb.sys, deadOwner), join(sb.shortBase, liveOwner)])}) fs.mkdirSync(dir);`,
    ]);
    const currentOwner = `orca-s-${String(held.run.child.pid)}-stranger`;
    const left = unownedIn(sb);
    await strangerLeaves({ dirs: [...left.dirs, join(sb.shortBase, currentOwner)], files: left.files });
    return { run: await releaseHeld(held), unowned: namesOf(left), deadOwner, liveOwner, currentOwner };
  });
  afterAll(() => scope.dispose());

  it("#1234 标准 4：退出码非 0，报错那一行只点名自己漏的，别人的只进提示", async () => {
    const { run, unowned } = await mixed();
    expect({ failed: failed(run), own: saidAbout(run, "orca-own-plain"), others: saidAll(run, unowned) }, tail(run.output))
      .toEqual({ failed: true, own: "报错点名", others: HINTED_ALL });
  });

  it("#1234 标准 3：在自己账上的，名字里写的主人死了或还活着都报错", async () => {
    const { run, deadOwner, liveOwner } = await mixed();
    expect({ failed: failed(run), dead: saidAbout(run, deadOwner), live: saidAbout(run, liveOwner) }, tail(run.output))
      .toEqual({ failed: true, dead: "报错点名", live: "报错点名" });
  });

  it("#1234 标准 3：名字写明是当前 vitest 主进程的，不是它建的也照旧报错（护栏，改之前也绿）", async () => {
    const { run, currentOwner } = await mixed();
    expect({ failed: failed(run), said: saidAbout(run, currentOwner) }, tail(run.output)).toEqual({ failed: true, said: "报错点名" });
  });
});
