// 停程序判断（ADR 0038 第 13 节）。样本里的命令、进程号、路径都是编的。
// 话用哪种语言由实现定（产品源码里不许写中文字面量），这里只核结构和照抄的命令。
import { expect, it } from "vitest";
import { judgeStopCommand, type StopCommandJudgement } from "./stop-command-judge.ts";

type StopCategory = "pattern" | "lookup" | "self";
type Denied = readonly (readonly [command: string, category: StopCategory])[];

/** AI 主进程 5101，往上是 5000、1；它和上级的进程组是 5100、5000。 */
const LINEAGE = { pids: [5101, 5000, 1], processGroups: [5100, 5000] } as const;

/** 没有 failure：放行是看懂了才放的，不是读不懂放过去的。 */
const ALLOWED = { decision: "allow" } as const;

function judge(command: string): StopCommandJudgement {
  return judgeStopCommand({ command, readLineage: () => LINEAGE });
}

const FIX_PARTS: Readonly<Record<StopCategory, readonly string[]>> = {
  pattern: ["pgrep -fl", "lsof -i:", "kill <"],
  lookup: ["pgrep -fl", "lsof -i:", "kill <"],
  self: ["ps -o pid,ppid,command -p"],
};

/** 拦下的话缺什么：一句为什么、照抄的改法、改法后面那句“觉得拦错了”。空数组就是齐了。 */
function explanationProblems(command: string): readonly string[] {
  const result = judge(command);
  if (result.decision !== "deny") return ["没拦"];
  const { why, fix, message } = result;
  const checks: readonly (readonly [boolean, string])[] = [
    [why.trim() !== "", "没说为什么"],
    [fix.trim() !== "", "没给改法"],
    [message.includes(why), "话里没带为什么"],
    [message.includes(fix), "话里没带改法"],
    [message.slice(message.indexOf(fix) + fix.length).trim() !== "", "改法后面缺末尾那句"],
  ];
  return checks.filter(([holds]) => !holds).map(([, problem]) => problem);
}

/** 除了话要齐，原因类别和那一类的改法也要对。 */
function denialProblems(command: string, category: StopCategory): readonly string[] {
  const result = judge(command);
  if (result.decision !== "deny") return ["没拦"];
  const missing = FIX_PARTS[category].filter((part) => !result.fix.includes(part)).map((part) => `改法里缺 ${part}`);
  const wrong = result.category === category ? [] : [`原因类别是 ${result.category}，应是 ${category}`];
  return [...explanationProblems(command), ...wrong, ...missing];
}

// ---- 对照表两列，逐行 ----

const TABLE_DENIED: Denied = [
  ["pkill -f 'my-server|watch'", "pattern"],
  ["killall node", "pattern"],
  ["kill $(pgrep -f my-server)", "lookup"],
  ["pgrep -f my-server | xargs kill", "lookup"],
  ["for p in $(pgrep -f my-server); do ps -p $p | grep -q my-server && kill $p; done", "lookup"],
  ["ps aux | grep watch | awk '{print $2}' | xargs kill -9", "lookup"],
  ["kill $(lsof -t -i:3000)", "lookup"],
  ["fuser -k 3000/tcp", "pattern"],
  ["p=$!; p=$(ps -o ppid= -p $p); kill $p", "lookup"],
  ["kill -1", "self"],
  ["kill 0", "self"],
  ["kill $PPID", "self"],
  ["kill 5101", "self"],
  ["kill 5000", "self"],
  ["pkill -P 1", "self"],
  ["sudo pkill x", "pattern"],
  ["command killall x", "pattern"],
  ["bash -c 'killall x'", "pattern"],
  ["ssh h 'pkill x'", "pattern"],
];

const TABLE_ALLOWED: readonly string[] = [
  "pkill -P 4321",
  "pkill -F server.pid",
  "my-server & p=$!; kill $p",
  'kill "$(cat server.pid)"',
  "kill $SERVER_PID",
  "pgrep -fl my-server",
  'for p in $(pgrep -f my-server); do [ "$(readlink /proc/$p/cwd)" = "$PWD" ] && kill $p; done',
  'for p in $(pgrep -f my-server); do [ "$(ps -o ppid= -p $p)" -eq $$ ] || continue; kill $p; done',
  "lsof -i:3000",
  "kill 4321",
  'stop() { kill "$1"; }; stop 4321',
  "pgrep -P $$ | xargs kill",
  "kill -- -4321",
  "kill %1",
  "echo 'do not pkill'",
  "pkill -0 x",
];

it.each(TABLE_DENIED)("拦，并说明为什么和改法：%s", (command, category) => {
  expect(denialProblems(command, category), command).toEqual([]);
});

it.each(TABLE_ALLOWED)("放行：%s", (command) => {
  expect(judge(command), command).toEqual(ALLOWED);
});

it.each([
  ["pkill -f 'my-server|watch'", "pkill"],
  ["killall node", "killall"],
  ["fuser -k 3000/tcp", "fuser"],
  ["sudo pkill x", "pkill"],
])("为什么里点出命中了哪种写法：%s", (command, program) => {
  const result = judge(command);
  expect(result.decision === "deny" ? result.why : "没拦").toContain(program);
});

it.each(["pgrep -fl 'my-server'", "ps -o pid,ppid,command -p 4321"])("改法里叫人跑的命令本身放行：%s", (command) => {
  expect(judge(command), command).toEqual(ALLOWED);
});

// ---- 正文写明、对照表里没有的形状 ----

const SHAPES_DENIED: Denied = [
  // 带路径
  ["/usr/bin/pkill x", "pattern"],
  ["/usr/bin/killall x", "pattern"],
  ["/usr/bin/fuser -k 3000/tcp", "pattern"],
  ["/bin/kill $(pgrep -f my-server)", "lookup"],
  // 包在别的里面
  ["sudo -u deploy pkill x", "pattern"],
  ["exec pkill x", "pattern"],
  ["setsid pkill x", "pattern"],
  ["time pkill x", "pattern"],
  ["timeout 5 pkill x", "pattern"],
  ["env FOO=1 pkill x", "pattern"],
  ["nohup pkill x", "pattern"],
  ["nice -n 5 pkill x", "pattern"],
  ["echo x | xargs pkill", "pattern"],
  ["find . -name server.pid -exec pkill x \\;", "pattern"],
  ["eval 'pkill x'", "pattern"],
  ["trap 'pkill x' EXIT", "pattern"],
  ["ssh h pkill x", "pattern"],
  ["bash <<'EOF'\npkill x\nEOF", "pattern"],
  ["echo $(pkill x)", "pattern"],
  ["sudo bash -c 'kill $(pgrep -f my-server)'", "lookup"],
  // 现查来的号经别的路子传到 kill
  ["kill $(pidof my-server)", "lookup"],
  ["kill `pgrep -f my-server`", "lookup"],
  ["kill $(fuser 3000/tcp)", "lookup"],
  ["pids=$(pgrep -f my-server); kill $pids", "lookup"],
  ['pids=($(pidof my-server)); kill "${pids[@]}"', "lookup"],
  ['stop() { kill "$1"; }; stop $(pgrep -f my-server)', "lookup"],
  ['pgrep -f my-server | while read p; do kill "$p"; done', "lookup"],
  ['p=$!; [ -n "$p" ] || p=$(pgrep -f my-server); kill $p', "lookup"],
  // 自己或上级
  ["kill 1", "self"],
  ["kill -9 -1", "self"],
  ["kill -- -1", "self"],
  ["kill -TERM 0", "self"],
  ['kill "$PPID"', "self"],
  ["kill -s HUP 5101", "self"],
  ["kill 4321 5101", "self"],
  ["kill -1 5101", "self"],
  ["kill -- -5100", "self"],
  ["pkill -P $PPID", "self"],
  ["pkill -g 5100", "self"],
  ["pgrep -P $PPID | xargs kill", "self"],
  ["kill $(pgrep -P 5101)", "self"],
];

const SHAPES_ALLOWED: readonly string[] = [
  // 只探活、列信号
  "kill -0 $(pgrep -f my-server)",
  "kill -s 0 $(pgrep -f my-server)",
  "kill -l",
  "pkill -0 -f my-server",
  "killall -0 node",
  // 提一句、写进文件
  "printf '%s\\n' 'killall node' > notes.txt",
  "cat > notes.md <<'EOF'\npkill -f my-server\nEOF",
  "git commit -m 'do not killall node'",
  // 按父进程、进程组查的；收窄过的
  "kill $(pgrep -P 4321)",
  "pgrep -g 4321 | xargs kill",
  "ps --ppid 4321 -o pid= | xargs kill",
  "pkill -g 4321",
  "pkill -P $$",
  "pkill -F server.pid -f my-server",
  // 看不出号从哪来
  "read p < server.pid; kill $p",
  "for p in $(cat pids.txt); do kill $p; done",
  // -1 是信号名；$$ 是跑命令的 shell
  "kill -1 4321",
  "kill $$",
  // ssh 里面那段不核本机的上级进程号
  "ssh h 'kill 5101'",
];

it.each(SHAPES_DENIED)("别的写法也拦：%s", (command, category) => {
  expect(denialProblems(command, category), command).toEqual([]);
});

it.each(SHAPES_ALLOWED)("别的写法放行：%s", (command) => {
  expect(judge(command), command).toEqual(ALLOWED);
});

// killall5 归哪一类标准没写，只要求拦、说清为什么和改法。
it.each(["killall5", "killall5 -9", "/usr/sbin/killall5", "sudo killall5"])("拦 killall5：%s", (command) => {
  expect(explanationProblems(command), command).toEqual([]);
});

it.each(["ssh h 'kill 0'", "ssh h 'kill 1'", "ssh h 'kill -- -1'", "ssh h 'pkill -P 1'"])("ssh 里面写死的 0、1、-1 照拦：%s", (command) => {
  expect(judge(command).decision).toBe("deny");
});

// ---- 核过归属再停 ----

const FOUND = "p=$(pgrep -f my-server); ";

it.each([
  `${FOUND}if [ "$(readlink /proc/$p/cwd)" = "$PWD" ]; then kill $p; fi`,
  `${FOUND}case "$(readlink /proc/$p/cwd)" in "$PWD"*) kill $p ;; esac`,
  `${FOUND}cwd=$(readlink /proc/$p/cwd); [ "$cwd" = "$PWD" ] && kill $p`,
  `${FOUND}[ "$(ps -o pgid= -p $p)" -eq 4321 ] && kill $p`,
  `${FOUND}[ "$(readlink /proc/$p/cwd)" = "$PWD" ] || exit 1; kill $p`,
  `stop() { ${FOUND}[ "$(readlink /proc/$p/cwd)" = "$PWD" ] || return; kill $p; }; stop`,
])("核过归属再停的放行：%s", (command) => {
  expect(judge(command), command).toEqual(ALLOWED);
});

it.each([
  `${FOUND}[ "$(cat /proc/$p/comm)" = my-server ] && kill $p`,
  `${FOUND}ps -p $p -o command= | grep -q my-server || exit 1; kill $p`,
  `${FOUND}[ "$(readlink /proc/$$/cwd)" = "$PWD" ] && kill $p`,
  `${FOUND}readlink /proc/$p/cwd; kill $p`,
  `${FOUND}[ "$(readlink /proc/$p/cwd)" = "$PWD" ] && echo mine; kill $p`,
])("只核名字、核的不是这个号、读了没挡住停的照拦：%s", (command) => {
  expect(denialProblems(command, "lookup"), command).toEqual([]);
});

// ---- 判断自己出错：放行，并返回能记账的结果 ----

const LIMIT = 65_536;
const HEAD = "pkill my-server #";
const AT_LIMIT = HEAD + "a".repeat(LIMIT - HEAD.length);

it("正好 65,536 个字符的命令照常判", () => {
  expect(denialProblems(AT_LIMIT, "pattern")).toEqual([]);
});

it("超过 65,536 个字符：放行，记一笔过长", () => {
  expect(judge(`${AT_LIMIT}a`)).toEqual({ decision: "allow", failure: "too_long" });
});

it.each(["pkill -f 'my-server", "kill $(pgrep -f my-server", "if true; then pkill x"])(
  "解析报错：放行，记一笔读不懂：%s",
  (command) => {
    expect(judge(command)).toEqual({ decision: "allow", failure: "parse_error" });
  },
);

it("判断里抛错：放行，记一笔，不往外抛", () => {
  const readLineage = (): never => {
    throw new Error("查不到往上的进程号");
  };
  expect(judgeStopCommand({ command: "kill 4321", readLineage })).toEqual({
    decision: "allow",
    failure: "internal_error",
  });
});
