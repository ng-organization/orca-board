import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  checkTextAgainstOwnerQuoteCache,
  resolveDefaultOwnerQuoteRoots,
  updateOwnerQuoteCache,
} from "../index.ts";

type ResolveDefaultRootsForPlatform = (
  env?: Readonly<Record<string, string | undefined>>,
  platform?: NodeJS.Platform,
) => readonly string[];

const resolveRootsForPlatform: ResolveDefaultRootsForPlatform =
  resolveDefaultOwnerQuoteRoots;

const MAC_SLOT_OWNER_QUOTE =
  "导出月度考勤汇总表时要把请假天数和调休小时数拆成两列单独核对不能混在一栏里";
const MAC_SLOT_AI_REPLY =
  "好的，我先把报表导出模块里的列定义拆开，补好校验后再跑一遍测试";
const UNRELATED_CLEAN_NOTE =
  "今天整理了构建脚本里的目录清理步骤，所有本地检查都已经顺利通过";

let sandboxDir: string;
let homeDir: string;
let xdgDataDir: string;
let xdgCacheDir: string;

function toRealOrResolved(targetPath: string): string {
  return existsSync(targetPath) ? realpathSync(targetPath) : resolve(targetPath);
}

function canonicalRootsFor(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): readonly string[] {
  return resolveRootsForPlatform(env, platform).map(toRealOrResolved);
}

function makeSlotCliDir(agySwapDir: string, slotName: string): string {
  const cliDir = join(agySwapDir, "sessions", slotName, "antigravity-cli");
  mkdirSync(cliDir, { recursive: true });
  return realpathSync(cliDir);
}

function writeAgyTranscriptFile(
  slotCliDir: string,
  sessionId: string,
  records: readonly Record<string, string>[],
): string {
  const transcriptPath = join(
    slotCliDir,
    "brain",
    sessionId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  mkdirSync(dirname(transcriptPath), { recursive: true });
  const body = records.map((record) => `${JSON.stringify(record)}\n`).join("");
  writeFileSync(transcriptPath, body, "utf8");
  return transcriptPath;
}

beforeEach(() => {
  sandboxDir = mkdtempSync(join(tmpdir(), "oq-agy-slots-"));
  homeDir = join(sandboxDir, "home");
  xdgDataDir = join(sandboxDir, "xdg-data");
  xdgCacheDir = join(sandboxDir, "xdg-cache");
  for (const dir of [homeDir, xdgDataDir, xdgCacheDir]) {
    mkdirSync(dir, { recursive: true });
  }
});

afterEach(() => {
  rmSync(sandboxDir, { recursive: true, force: true });
});

it("找对话目录改严：Mac 默认目录含多个槽位与非目录项", () => {
  const macAgyDir = join(homeDir, "Library", "Application Support", "agy-swap");
  const slotOne = makeSlotCliDir(macAgyDir, "slot-1");
  const slotTwo = makeSlotCliDir(macAgyDir, "slot-2");

  const externalSlotTarget = join(sandboxDir, "external-slot-target");
  const externalCliDir = join(externalSlotTarget, "antigravity-cli");
  mkdirSync(externalCliDir, { recursive: true });
  symlinkSync(externalSlotTarget, join(macAgyDir, "sessions", "slot-link"), "dir");

  const incompleteSlot = join(macAgyDir, "sessions", "slot-without-cli");
  mkdirSync(incompleteSlot, { recursive: true });
  const nonDirEntry = join(macAgyDir, "sessions", "state.json");
  writeFileSync(nonDirEntry, "{}\n", "utf8");

  const roots = canonicalRootsFor(
    { HOME: homeDir, XDG_DATA_HOME: xdgDataDir, AGY_SWAP_HOME: "   " },
    "darwin",
  );
  expect({
    hasSlotOne: roots.includes(slotOne),
    hasSlotTwo: roots.includes(slotTwo),
    hasSymlinkSlot: roots.includes(realpathSync(externalCliDir)),
    hasIncompleteSlot: roots.includes(toRealOrResolved(join(incompleteSlot, "antigravity-cli"))),
    hasNonDirEntry: roots.includes(toRealOrResolved(join(nonDirEntry, "antigravity-cli"))),
  }).toEqual({
    hasSlotOne: true,
    hasSlotTwo: true,
    hasSymlinkSlot: true,
    hasIncompleteSlot: false,
    hasNonDirEntry: false,
  });
});

it("找对话目录改严：Mac 同时设有波浪号 AGY_SWAP_HOME、系统默认目录与 XDG 数据目录", () => {
  const tildeSlot = makeSlotCliDir(join(homeDir, "agy-from-tilde"), "slot-tilde");
  const bareTildeSlot = makeSlotCliDir(homeDir, "slot-bare-tilde");
  const macDefaultSlot = makeSlotCliDir(
    join(homeDir, "Library", "Application Support", "agy-swap"),
    "slot-mac",
  );
  const xdgSlot = makeSlotCliDir(join(xdgDataDir, "agy-swap"), "slot-xdg");

  const rootsWithSubpathTilde = canonicalRootsFor(
    { HOME: homeDir, XDG_DATA_HOME: xdgDataDir, AGY_SWAP_HOME: "~/agy-from-tilde" },
    "darwin",
  );
  const rootsWithBareTilde = canonicalRootsFor(
    { HOME: homeDir, XDG_DATA_HOME: xdgDataDir, AGY_SWAP_HOME: "~" },
    "darwin",
  );

  expect({
    subpathTilde: {
      tildeSlot: rootsWithSubpathTilde.includes(tildeSlot),
      macDefaultSlot: rootsWithSubpathTilde.includes(macDefaultSlot),
      xdgSlot: rootsWithSubpathTilde.includes(xdgSlot),
    },
    bareTilde: {
      bareTildeSlot: rootsWithBareTilde.includes(bareTildeSlot),
      macDefaultSlot: rootsWithBareTilde.includes(macDefaultSlot),
      xdgSlot: rootsWithBareTilde.includes(xdgSlot),
    },
  }).toEqual({
    subpathTilde: { tildeSlot: true, macDefaultSlot: true, xdgSlot: true },
    bareTilde: { bareTildeSlot: true, macDefaultSlot: true, xdgSlot: true },
  });
});

it("找对话目录改严：Mac 保留原有 XDG 数据目录、无 XDG 回退目录及既有对话根", () => {
  const claudeHome = join(homeDir, ".claude");
  const claudeAlt = join(sandboxDir, "claude-alt");
  const geminiCli = join(homeDir, ".gemini", "antigravity-cli");
  for (const dir of [claudeHome, claudeAlt, geminiCli]) {
    mkdirSync(dir, { recursive: true });
  }
  const xdgSlot = makeSlotCliDir(join(xdgDataDir, "agy-swap"), "slot-xdg");
  const localShareSlot = makeSlotCliDir(
    join(homeDir, ".local", "share", "agy-swap"),
    "slot-local-share",
  );

  const rootsWithXdg = canonicalRootsFor(
    { HOME: homeDir, CLAUDE_CONFIG_DIR: claudeAlt, XDG_DATA_HOME: xdgDataDir },
    "darwin",
  );
  const rootsWithoutXdg = canonicalRootsFor(
    { HOME: homeDir, CLAUDE_CONFIG_DIR: claudeAlt },
    "darwin",
  );

  expect({
    withXdg: {
      claudeHome: rootsWithXdg.includes(realpathSync(claudeHome)),
      claudeAlt: rootsWithXdg.includes(realpathSync(claudeAlt)),
      geminiCli: rootsWithXdg.includes(realpathSync(geminiCli)),
      xdgSlot: rootsWithXdg.includes(xdgSlot),
      localShareSlot: rootsWithXdg.includes(localShareSlot),
    },
    withoutXdg: {
      claudeHome: rootsWithoutXdg.includes(realpathSync(claudeHome)),
      claudeAlt: rootsWithoutXdg.includes(realpathSync(claudeAlt)),
      geminiCli: rootsWithoutXdg.includes(realpathSync(geminiCli)),
      localShareSlot: rootsWithoutXdg.includes(localShareSlot),
    },
  }).toEqual({
    withXdg: {
      claudeHome: true,
      claudeAlt: true,
      geminiCli: true,
      xdgSlot: true,
      localShareSlot: false,
    },
    withoutXdg: {
      claudeHome: true,
      claudeAlt: true,
      geminiCli: true,
      localShareSlot: true,
    },
  });
});

interface MacAliasCase {
  readonly label: string;
  readonly buildAgySwapHome: (home: string, work: string) => string;
}

const MAC_ALIAS_CASES: readonly MacAliasCase[] = [
  {
    label: "波浪号路径",
    buildAgySwapHome: (): string => "~/Library/Application Support/agy-swap",
  },
  {
    label: "末尾带斜杠的绝对路径",
    buildAgySwapHome: (home: string): string =>
      `${join(home, "Library", "Application Support", "agy-swap")}/`,
  },
  {
    label: "指向系统默认目录的符号链接",
    buildAgySwapHome: (home: string, work: string): string => {
      const linkPath = join(work, "mac-agy-swap-link");
      symlinkSync(join(home, "Library", "Application Support", "agy-swap"), linkPath, "dir");
      return linkPath;
    },
  },
];

it.each(MAC_ALIAS_CASES)(
  "找对话目录改严：Mac 的 AGY_SWAP_HOME 与系统默认目录指向同一真实路径（$label）",
  ({ buildAgySwapHome }) => {
    const macAgyDir = join(homeDir, "Library", "Application Support", "agy-swap");
    const macSlot = makeSlotCliDir(macAgyDir, "slot-dup");
    const agySwapHome = buildAgySwapHome(homeDir, sandboxDir);

    const roots = canonicalRootsFor(
      { HOME: homeDir, XDG_DATA_HOME: xdgDataDir, AGY_SWAP_HOME: agySwapHome },
      "darwin",
    );
    expect(roots.filter((r) => r === macSlot)).toEqual([macSlot]);
  },
);

it("找对话目录改严：Linux 未设与已设 XDG_DATA_HOME 时的默认槽位目录", () => {
  const localShareSlot = makeSlotCliDir(
    join(homeDir, ".local", "share", "agy-swap"),
    "slot-linux-local",
  );
  const xdgSlot = makeSlotCliDir(join(xdgDataDir, "agy-swap"), "slot-linux-xdg");
  const macSlot = makeSlotCliDir(
    join(homeDir, "Library", "Application Support", "agy-swap"),
    "slot-mac-only",
  );

  const rootsWithoutXdg = canonicalRootsFor({ HOME: homeDir }, "linux");
  const rootsWithXdg = canonicalRootsFor(
    { HOME: homeDir, XDG_DATA_HOME: xdgDataDir },
    "linux",
  );

  expect({
    withoutXdg: {
      localShareSlot: rootsWithoutXdg.includes(localShareSlot),
      xdgSlot: rootsWithoutXdg.includes(xdgSlot),
      macSlot: rootsWithoutXdg.includes(macSlot),
    },
    withXdg: {
      localShareSlot: rootsWithXdg.includes(localShareSlot),
      xdgSlot: rootsWithXdg.includes(xdgSlot),
      macSlot: rootsWithXdg.includes(macSlot),
    },
  }).toEqual({
    withoutXdg: { localShareSlot: true, xdgSlot: false, macSlot: false },
    withXdg: { localShareSlot: false, xdgSlot: true, macSlot: false },
  });
});

it("找对话目录改严：Linux 同时设有波浪号或绝对路径 AGY_SWAP_HOME 与默认数据目录", () => {
  const tildeSlot = makeSlotCliDir(join(homeDir, "linux-agy-tilde"), "slot-tilde");
  const absCustomDir = join(sandboxDir, "linux-agy-abs");
  const absSlot = makeSlotCliDir(absCustomDir, "slot-abs");
  const localShareSlot = makeSlotCliDir(
    join(homeDir, ".local", "share", "agy-swap"),
    "slot-local",
  );
  const xdgSlot = makeSlotCliDir(join(xdgDataDir, "agy-swap"), "slot-xdg");
  const macSlot = makeSlotCliDir(
    join(homeDir, "Library", "Application Support", "agy-swap"),
    "slot-mac",
  );

  const rootsTildeAndLocal = canonicalRootsFor(
    { HOME: homeDir, AGY_SWAP_HOME: "~/linux-agy-tilde" },
    "linux",
  );
  const rootsAbsAndXdg = canonicalRootsFor(
    { HOME: homeDir, XDG_DATA_HOME: xdgDataDir, AGY_SWAP_HOME: absCustomDir },
    "linux",
  );

  expect({
    tildeAndLocal: {
      tildeSlot: rootsTildeAndLocal.includes(tildeSlot),
      localShareSlot: rootsTildeAndLocal.includes(localShareSlot),
      macSlot: rootsTildeAndLocal.includes(macSlot),
    },
    absAndXdg: {
      absSlot: rootsAbsAndXdg.includes(absSlot),
      xdgSlot: rootsAbsAndXdg.includes(xdgSlot),
      localShareSlot: rootsAbsAndXdg.includes(localShareSlot),
      macSlot: rootsAbsAndXdg.includes(macSlot),
    },
  }).toEqual({
    tildeAndLocal: { tildeSlot: true, localShareSlot: true, macSlot: false },
    absAndXdg: { absSlot: true, xdgSlot: true, localShareSlot: false, macSlot: false },
  });
});

it("找对话目录改严：Linux 的 AGY_SWAP_HOME 与默认数据目录指向同一真实路径", () => {
  const localShareSlot = makeSlotCliDir(
    join(homeDir, ".local", "share", "agy-swap"),
    "slot-shared-local",
  );
  const xdgAgyDir = join(xdgDataDir, "agy-swap");
  const xdgSlot = makeSlotCliDir(xdgAgyDir, "slot-shared-xdg");
  const xdgLink = join(sandboxDir, "linux-xdg-agy-link");
  symlinkSync(xdgAgyDir, xdgLink, "dir");

  const rootsFromTilde = canonicalRootsFor(
    { HOME: homeDir, AGY_SWAP_HOME: "~/.local/share/agy-swap" },
    "linux",
  );
  const rootsFromSymlink = canonicalRootsFor(
    { HOME: homeDir, XDG_DATA_HOME: xdgDataDir, AGY_SWAP_HOME: xdgLink },
    "linux",
  );

  expect({
    localMatches: rootsFromTilde.filter((r) => r === localShareSlot),
    xdgMatches: rootsFromSymlink.filter((r) => r === xdgSlot),
  }).toEqual({
    localMatches: [localShareSlot],
    xdgMatches: [xdgSlot],
  });
});

it("找对话目录改严：Mac 默认目录槽位下现造对话并跑原话入库比对", () => {
  const macSlotCliDir = makeSlotCliDir(
    join(homeDir, "Library", "Application Support", "agy-swap"),
    "slot-mac-quote",
  );
  writeAgyTranscriptFile(macSlotCliDir, "sess-mac-quote-1", [
    {
      type: "USER_INPUT",
      status: "DONE",
      content: `<USER_REQUEST>${MAC_SLOT_OWNER_QUOTE}</USER_REQUEST>`,
    },
    {
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: MAC_SLOT_AI_REPLY,
    },
  ]);

  const env = {
    HOME: homeDir,
    XDG_DATA_HOME: xdgDataDir,
    XDG_CACHE_HOME: xdgCacheDir,
  };
  const roots = resolveRootsForPlatform(env, "darwin");
  const cacheDir = join(xdgCacheDir, "orca-board", "owner-quote");
  const updated = updateOwnerQuoteCache({ roots, cacheDir });

  expect({
    files: updated.files,
    hasBytes: updated.bytesRead > 0,
    ownerMatched: checkTextAgainstOwnerQuoteCache({
      roots,
      cacheDir,
      text: `变更说明：${MAC_SLOT_OWNER_QUOTE}。`,
    }).matched,
    aiReplyMatched: checkTextAgainstOwnerQuoteCache({
      roots,
      cacheDir,
      text: `助手回复：${MAC_SLOT_AI_REPLY}。`,
    }).matched,
    cleanMatched: checkTextAgainstOwnerQuoteCache({
      roots,
      cacheDir,
      text: UNRELATED_CLEAN_NOTE,
    }).matched,
  }).toEqual({
    files: 1,
    hasBytes: true,
    ownerMatched: true,
    aiReplyMatched: false,
    cleanMatched: false,
  });
});
