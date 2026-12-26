import { describe, expect, it } from "vitest";
import { hasUnscrubbedHomePath } from "@orca-board/contract";
import { sanitizeTerminalTitle, scrubHomePaths } from "./path-scrubber.ts";

const ACCOUNT = "zed7";
const LINUX_HOME = `/home/${ACCOUNT}`;
const MAC_HOME = `/Users/${ACCOUNT}`;
const OWN_HOMES = [LINUX_HOME, MAC_HOME, `/var/home/${ACCOUNT}`, `/data/people/${ACCOUNT}`];
const ESC = String.fromCharCode(0x1b);
const LEADS = [
  "", "cat ", '"', "(", "=", ":", "中文", "-I", "-v", "x", "_", "-", "~", "...",
  "\\n", "\\t", `${ESC}[32m`, "a/", "/mnt/disk", "/System/Volumes/Data", "/tmp/x/", "$D/",
  "file://", "vscode://file", "http://127.0.0.1:80",
];
const DOTS = ["", "./", "../", ".././", "./../", "../../", "..//", "/"];
const TAILS = ["", "/a.txt", '/a.txt"', " b", ":ro", ")", ",x", ";ls"];

function composeTexts(homeDir: string): readonly string[] {
  return LEADS.flatMap((lead) =>
    DOTS.flatMap((dots) =>
      TAILS.map((tail) => `${lead}${dots}${dots === "" ? homeDir : homeDir.slice(1)}${tail}`),
    ),
  );
}

describe("主目录遮盖：不管前后接什么都成立", () => {
  it.each(OWN_HOMES)("自己的主目录 %s：结果里没有账号名，两处判断对得上", (homeDir) => {
    const wrong = composeTexts(homeDir).filter((text) => {
      const scrubbed = scrubHomePaths(text, homeDir);
      return scrubbed.includes(ACCOUNT) || hasUnscrubbedHomePath(scrubbed);
    });
    expect(wrong).toEqual([]);
  });

  it.each([
    `cat /home/./${ACCOUNT}/a.txt`,
    `cat ../home/./${ACCOUNT}/a.txt`,
    `cat /home/../home/${ACCOUNT}/a.txt`,
    `cat ../home/../home/${ACCOUNT}/a.txt`,
    `cat /tmp/x/../../home/${ACCOUNT}/a.txt`,
    `cat .../../home/${ACCOUNT}/a.txt`,
  ])("路径中间带 ./、../：%s", (text) => {
    expect(hasUnscrubbedHomePath(text)).toBe(true);
    expect(scrubHomePaths(text, LINUX_HOME)).not.toContain(ACCOUNT);
    expect(scrubHomePaths(text)).not.toContain(ACCOUNT);
  });

  it.each(OWN_HOMES)("自己的主目录 %s 前面带 ../、后面紧跟别的字", (homeDir) => {
    const wrong = ["|wc", "&&ls", "*", "，里面", "。", "（旧）", ". ", "里"]
      .map((tail) => scrubHomePaths(`cat ../..${homeDir}${tail}`, homeDir))
      .filter((shown) => shown.includes(ACCOUNT));
    expect(wrong).toEqual([]);
  });

  it.each([undefined, LINUX_HOME])("换过的结果不再被当成没遮住，标题不丢（主目录 %s）", (homeDir) => {
    const text = "cat /home/../home/other9/a.txt";
    const scrubbed = scrubHomePaths(text, homeDir);
    expect(scrubbed).not.toContain("other9");
    expect(hasUnscrubbedHomePath(scrubbed)).toBe(false);
    expect(sanitizeTerminalTitle(text, homeDir)).toBe(scrubbed);
  });

  it("带颜色码的终端标题照旧显示成 ~", () => {
    expect(sanitizeTerminalTitle(`${ESC}[32m${LINUX_HOME}/a.txt${ESC}[0m`, LINUX_HOME)).toBe("~/a.txt");
  });
});

describe("主目录遮盖：普通相对路径原样显示", () => {
  it.each([
    'import { Header } from "../home/Header";',
    "../home/index.ts",
    "./home/index.ts",
    "../Users/List.tsx",
    "../users/api/list.ts",
  ])("%s", (text) => {
    expect(hasUnscrubbedHomePath(text)).toBe(false);
    expect(scrubHomePaths(text, LINUX_HOME)).toBe(text);
    expect(scrubHomePaths(text)).toBe(text);
  });
});

describe("主目录遮盖：拼成目录名的写法后面接标点", () => {
  it.each([")", ",", ";", ":", "]", "}", ">", "|", "&"])("后面是 %s", (mark) => {
    const linux = scrubHomePaths(`/tmp/claude/-home-${ACCOUNT}${mark} x`, LINUX_HOME);
    const mac = scrubHomePaths(`/tmp/claude/-Users-${ACCOUNT}${mark} x`, MAC_HOME);
    expect([linux, mac]).toEqual([`/tmp/claude/~${mark} x`, `/tmp/claude/~${mark} x`]);
  });

  it.each(["*", "?", ".jsonl", "=1", "$X", "，里面", "。", "（旧）", "里"])("后面是别的字：%s", (tail) => {
    expect(scrubHomePaths(`/tmp/claude/-home-${ACCOUNT}${tail}`, LINUX_HOME)).toBe(`/tmp/claude/~${tail}`);
  });

  it.each([`-home-${ACCOUNT}7-x`, `-home-${ACCOUNT}_x`, `my-home-${ACCOUNT}-tools`])(
    "别的名字不动：%s",
    (text) => {
      expect(scrubHomePaths(text, LINUX_HOME)).toBe(text);
    },
  );

  it("主目录只有一段时不当成拼出来的名字", () => {
    expect(scrubHomePaths("ls /tmp/-my-dir/x", "/my-dir")).toBe("ls /tmp/-my-dir/x");
  });
});

describe("主目录遮盖：长串 ./、../ 不变慢", () => {
  it.each(["../", "./"])("四万段 %s", (step) => {
    const text = `cat ${step.repeat(40_000)}x`;
    const startedAt = performance.now();
    expect(scrubHomePaths(text, LINUX_HOME)).toBe(text);
    expect(performance.now() - startedAt).toBeLessThan(1000);
  });
});

describe("主目录遮盖：反斜杠和大小写", () => {
  it.each([
    `cat ..\\..\\Users\\${ACCOUNT}\\a.txt`,
    `cat .\\..\\Users\\${ACCOUNT}\\a.txt`,
    `cat C:\\tmp\\..\\Users\\${ACCOUNT}\\a.txt`,
  ])("反斜杠的相对路径：%s", (text) => {
    expect(hasUnscrubbedHomePath(text)).toBe(true);
    expect(scrubHomePaths(text, `C:\\Users\\${ACCOUNT}`)).not.toContain(ACCOUNT);
    expect(scrubHomePaths(text)).not.toContain(ACCOUNT);
  });

  it.each([
    `cat ../users/${ACCOUNT}/a.txt`,
    `cat ../../USERS/${ACCOUNT}/a.txt`,
    `ls /tmp/claude/-users-${ACCOUNT}-demo/tasks`,
  ])("自己的主目录不分大小写：%s", (text) => {
    expect(scrubHomePaths(text, MAC_HOME)).not.toContain(ACCOUNT);
  });
});

describe("主目录遮盖：主目录以外的字一个不少", () => {
  const FRONTS = [
    "PATH=/usr/bin:", "scp a.txt host:", "docker run -v data:", "error:", "a:", "1:", "错误：", "a=", "-I", "$D", "",
  ];
  const BACKS = ["", "/a.txt", ":ro", "/x.ts:3:5", " b:c", ")"];

  it.each(OWN_HOMES)("自己的主目录 %s：只换主目录那一段", (homeDir) => {
    const wrong = FRONTS.flatMap((front) =>
      BACKS.map((back) => ({
        shown: scrubHomePaths(`${front}${homeDir}${back}`, homeDir),
        expected: `${front}~${back}`,
      })),
    ).filter(({ shown, expected }) => shown !== expected);
    expect(wrong).toEqual([]);
  });

  it.each(["src/Root/index.tsx", "./Root/index.tsx", "../Root/index.tsx"])(
    "主目录是 /root 时普通目录名原样显示：%s",
    (text) => {
      expect(scrubHomePaths(text, "/root")).toBe(text);
    },
  );
});

describe("主目录遮盖：长串斜杠不变慢", () => {
  it.each(["/", "\\"])("十万个 %s", (mark) => {
    const text = `cat ${mark.repeat(100_000)}x`;
    const startedAt = performance.now();
    expect(scrubHomePaths(text, LINUX_HOME)).toBe(text);
    expect(performance.now() - startedAt).toBeLessThan(1000);
  });
});

describe("主目录遮盖：反斜杠相对路径与 file:// 保留", () => {
  it.each([
    "..\\..\\Users\\other9\\a.txt",
    "..\\../Users/other9/a.txt",
    "../..\\Users\\other9\\a.txt",
    ".\\..\\home\\other9\\a.txt",
    "../Users\\other9/a.txt",
  ])("正反斜杠混着写也认得：%s", (text) => {
    expect(hasUnscrubbedHomePath(text)).toBe(true);
    expect(scrubHomePaths(text)).not.toContain("other9");
  });

  it.each([
    "..\\users\\api\\list.ts",
    "..\\..\\users\\components\\x.tsx",
    "..\\Home\\sections\\x.tsx",
    '"../users/api/list.ts\\n"',
    '"../home/index\\n"',
  ])("带反斜杠的普通相对路径原样显示：%s", (text) => {
    expect(hasUnscrubbedHomePath(text)).toBe(false);
    expect(scrubHomePaths(text)).toBe(text);
  });

  it.each(OWN_HOMES)("冒号前的单词以 file 结尾时照样只换主目录那一段（%s）", (homeDir) => {
    const wrong = ["file:", "logfile:", "Makefile:", "COPY Dockerfile:"]
      .flatMap((front) => ["", "/a.txt", ":3:5", "&&ls"].map((back) => ({
        shown: scrubHomePaths(`${front}${homeDir}${back}`, homeDir),
        expected: `${front}~${back}`,
      })))
      .filter(({ shown, expected }) => shown !== expected);
    expect(wrong).toEqual([]);
  });

  it.each([
    { input: `file:///home/${ACCOUNT}/a.txt`, homeDir: LINUX_HOME },
    { input: `file:///Users/${ACCOUNT}/a.txt`, homeDir: MAC_HOME },
    { input: "file:///root/a.txt", homeDir: "/root" },
    { input: `file:///data/people/${ACCOUNT}/a.txt`, homeDir: `/data/people/${ACCOUNT}` },
  ])("file:// 后的双斜杠保留（$homeDir）", ({ input, homeDir }) => {
    expect(scrubHomePaths(input, homeDir)).toBe("file://~/a.txt");
  });

  it.each(["cat file://host:8080/home/other9/a", "cat file://host:8080/root/a"])(
    "file:// 带端口时照样认得：%s",
    (text) => {
      expect(hasUnscrubbedHomePath(text)).toBe(true);
      expect(sanitizeTerminalTitle(text, LINUX_HOME) ?? "").not.toMatch(/other9|root/u);
    },
  );

  it.each([
    { input: `host_c:\\Users\\${ACCOUNT}\\a.txt`, homeDir: `C:\\Users\\${ACCOUNT}`, expected: "host_c:~\\a.txt" },
    { input: `errorC:\\Users\\${ACCOUNT}\\a`, homeDir: `C:\\Users\\${ACCOUNT}`, expected: "errorC:~\\a" },
    { input: `/data/people/${ACCOUNT}7/x`, homeDir: `/data/people/${ACCOUNT}`, expected: `/data/people/${ACCOUNT}7/x` },
  ])("盘符前边界与更长账号名原样保留：$input", ({ input, homeDir, expected }) => {
    expect(scrubHomePaths(input, homeDir)).toBe(expected);
  });
});

describe("主目录遮盖：没有空白的长串不变慢", () => {
  it.each(["-.", "../home/", "_../src/", "../Users/", ".../", "../..", ".../../"])("二十万字的 %s", (piece) => {
    const text = piece.repeat(Math.ceil(200_000 / piece.length));
    const startedAt = performance.now();
    expect(scrubHomePaths(text, LINUX_HOME)).toBe(text);
    expect(hasUnscrubbedHomePath(text)).toBe(false);
    expect(performance.now() - startedAt).toBeLessThan(1000);
  });
});
