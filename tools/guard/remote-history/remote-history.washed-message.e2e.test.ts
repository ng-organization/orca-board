// 问不出来时打的 git 报错洗得干不干净、还看不看得懂。报错由假 ssh 照念；登录名、口令、主机名全是编的。
import { afterEach, beforeEach, expect, it } from "vitest";
import { AskAgainRepos, HOST } from "./remote-history-ask-again-test-fixture.ts";

let fx: AskAgainRepos;

beforeEach(() => { fx = new AskAgainRepos(); });
afterEach(() => {
  fx.cleanup();
});

const URL_WITH_ALL = `ssh://zq7user%40corp:zq7%2Fpass%0atail7@${HOST}:2222/team/repo.git?token=zq7%21query`;
/** 登录名、口令、查询参数、主机名里编的记号，和看不见的字符：一个都不许打出来。 */
const FORBIDDEN = ["zq7", "tail7", "corp", "192.0.2.7", "40863", "2222", "fe80", "db8", "buildbox", "enE3", "zqSeven", "\u001B", "\u0007", "\u200B", "\n"];

it.each([
  { label: "单独出现的主机名", said: `ssh: Could not resolve hostname ${HOST}: Name or service not known\n`, keeps: "ssh: Could not resolve hostname ***: Name or service not known" },
  { label: "主机名大小写不同", said: `ssh: connect to host ${HOST.toUpperCase()} port 2222: Connection refused\n`, keeps: "connect to host *** port ***: Connection refused" },
  { label: "整条网址照抄", said: `cannot reach '${URL_WITH_ALL}': gone\n`, keeps: "cannot reach '***': gone" },
  { label: "换一种换码写法", said: "login %7a%717user%40corp refused\n", keeps: "login *** refused" },
  { label: "解了码单独出现", said: "user zq7user@corp pass zq7/pass and tail7 query zq7!query refused\n", keeps: "refused" },
  { label: "中间夹着看不见的字符和颜色码", said: "pass zq7\u200B/pa\u001B[31mss\u0007 refused\n", keeps: "pass *** refused" },
  { label: "别处的网址", said: "redirected to https://a:zq7other@other.invalid/x?k=zq7 ok\n", keeps: "redirected to *** ok" },
  {
    label: "ssh 报的是解析后的地址和端口",
    said: "Connection closed by 192.0.2.7 port 40863\nConnection reset by fe80::1%eth0 port 22\nbanner exchange: Connection to [2001:db8::7]:2222: timed out\n",
    keeps: "Connection closed by *** port ***; Connection reset by *** port ***; banner exchange: Connection to ***: timed out",
  },
  {
    label: "ssh 别名背后的真主机名，长得像普通词",
    said: "ssh: Could not resolve hostname buildbox: Name or service not known\nssh: connect to host buildbox port 22: No route to host\n",
    keeps: "Could not resolve hostname ***: Name or service not known; ssh: connect to host *** port ***: No route to host",
  },
  {
    label: "known_hosts 和主机钥匙变了",
    said: "Warning: Permanently added '[192.0.2.7]:2222' (ED25519) to the list of known hosts.\nOffending key in /home/zq7me/.ssh/known_hosts:12\nHost key for buildbox has changed\n",
    keeps: "Permanently added '***' (***) to the list of known hosts.; Offending key in ***; Host key for *** has changed",
  },
  { label: "证书名对不上", said: "SSL: certificate subject name 'buildbox' does not match target host name 'real.zq7.invalid'\n", keeps: "certificate subject name '***' does not match target host name '***'" },
  { label: "代理的主机名和端口", said: "Could not resolve proxy: buildbox\nFailed to connect to buildbox port 2222\n", keeps: "Could not resolve proxy: ***; Failed to connect to *** port ***" },
  { label: "钥匙文件和仓库的路径", said: "Load key \"/home/zq7me/.ssh/id_x\": invalid format\n/zq7team/repo.git is missing\n", keeps: 'Load key "***": invalid format; *** is missing' },
  { label: "base64 的登录头", said: "Authorization: Basic buildbox\nsent enE3dXNlcjp6cTdwYXNz and zqSeven\n", keeps: "Authorization: Basic ***; sent *** and ***" },
  { label: "远端发来的话", said: "remote: zq7 anything\nPermission denied (publickey).\n", keeps: "Permission denied (publickey)." },
  { label: "长得没边的一行", said: `zq7${"x".repeat(60_000)}\nshort reason\n`, keeps: "short reason" },
])("报错洗干净再打：$label", async ({ said, keeps }) => {
  fx.setUp("main");
  fx.speakOverSsh(URL_WITH_ALL, said);
  const { reasons, notice } = await fx.checkPush(URL_WITH_ALL);
  expect(reasons).toEqual(["unaskable"]);
  expect(notice).toContain(keeps);
  expect(FORBIDDEN.filter((mark) => notice.trimEnd().toLowerCase().includes(mark.toLowerCase()))).toEqual([]);
});

// 主机名、登录名、口令都编成普通词：只有认对它们在网址里的位置，才遮得住。
it.each([
  { label: "路径里带 @", url: "ssh://alice:hunterpass@buildbox/t/r@v2" },
  { label: "短写法，路径里带 @", url: "alice@buildbox:t/r@v2" },
  { label: "口令里有没换码的 / 和 @", url: "ssh://alice:hunter/pass@more@buildbox/repo.git" },
])("认对网址里的登录名、口令和主机名：$label", async ({ url }) => {
  fx.setUp("main");
  const password = /:([^/].*)@buildbox/u.exec(url)?.[1] ?? "";
  fx.speakOverSsh(url, `buildbox is gone\nlogin alice ${password} refused\n`);
  const { reasons, notice } = await fx.checkPush(url);
  expect(reasons).toEqual(["unaskable"]);
  expect(notice).toMatch(/\*\*\* is gone; login (?:\*\*\* )+refused/u);
  expect(["alice", "hunter", "pass", "buildbox"].filter((mark) => notice.includes(mark))).toEqual([]);
});

it("http 网址路径里带 @，真的连不上：主机名和端口都不打", async () => {
  fx.setUp("main");
  const url = "http://zq7user:zq7pass@localhost:9/t/r@v2";
  fx.git(fx.local, ["config", "remote.origin.url", url]);
  const { notice } = await fx.checkPush(url);
  expect(notice).toMatch(/connect to \*\*\* port \*\*\*/u);
  expect(["localhost", "port 9", ":9", "zq7", "v2"].filter((mark) => notice.includes(mark))).toEqual([]);
});

it.each([{ label: "file://", scheme: "file://" }, { label: "本地路径", scheme: "" }])("远端是$label：报错里不带路径", async ({ scheme }) => {
  fx.setUp("main");
  const url = `${scheme}${fx.tempDir}/zq7 dir/gone.git`;
  fx.git(fx.local, ["config", "remote.origin.url", url]);
  const { notice } = await fx.checkPush(url);
  expect(notice).toContain("does not appear to be a git repository");
  expect([fx.tempDir, "zq7", "gone.git"].filter((mark) => notice.includes(mark))).toEqual([]);
});

it.each([
  {
    label: "连不上",
    said: `ssh: connect to host ${HOST} port 2222: Connection refused\n`,
    shown: "fatal: Could not read from remote repository.; ssh: connect to host *** port ***: Connection refused",
  },
  {
    label: "没权限",
    said: `zq7user@${HOST}: Permission denied (publickey).\n`,
    shown: "fatal: Could not read from remote repository.; ***: Permission denied (publickey).",
  },
  {
    label: "认不出主机",
    said: `ssh: Could not resolve hostname ${HOST}: Name or service not known\n`,
    shown: "fatal: Could not read from remote repository.; ssh: Could not resolve hostname ***: Name or service not known",
  },
  {
    label: "仓库不存在",
    said: `ERROR: Repository not found.\nfatal: repository 'https://${HOST}/zq7user/gone.git/' not found\n`,
    shown: "fatal: repository '***' not found; fatal: Could not read from remote repository.; ERROR: Repository not found.",
  },
])("遮完还看得懂：$label", async ({ said, shown }) => {
  fx.setUp("main");
  fx.speakOverSsh(URL_WITH_ALL, said);
  const { notice } = await fx.checkPush(URL_WITH_ALL);
  expect(notice).toContain(`（git 报错：${shown}`);
});

it("报错有几百 KB：只看头尾的整行，不留下半截口令，git 最后那句还在", async () => {
  fx.setUp("main");
  // 每行长度跟读取的块对不齐，总有一刀切在口令中间。
  fx.speakOverSsh(URL_WITH_ALL, `${"noise zq7/pass\n".repeat(30_000)}fatal: the last word\n`);
  const { notice } = await fx.checkPush(URL_WITH_ALL);
  expect(notice).toContain("git 报错：fatal: the last word; fatal: Could not read from remote repository.; noise ***; noise ***");
  expect(notice).not.toMatch(/zq7|pass/u);
});

it("报错太长：只打一小段", async () => {
  fx.setUp("main");
  fx.speakOverSsh(URL_WITH_ALL, "很长的报错 ".repeat(200));
  const { notice } = await fx.checkPush(URL_WITH_ALL);
  expect(notice.length).toBeLessThan(320);
  expect(notice).toContain("…");
});
