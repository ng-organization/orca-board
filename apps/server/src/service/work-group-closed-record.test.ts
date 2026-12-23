import { describe, expect, it } from "vitest";
import {
  readSessionIdFromArgs,
  pickLaunchArgs,
  buildClosedRecord,
} from "./work-group-closed-record.ts";

const PRETEND_SESSION = "12121212-3434-4565-8787-909090909090";
const OTHER_PRETEND_SESSION = "abababab-cdcd-4efe-9a9a-bcbcbcbcbcbc";

describe("pickLaunchArgs：关人前只留重起用得上的参数（#1380）", () => {
  it("虚构的口令、密钥和开场白都丢掉，模型、强度、放行开关留下", () => {
    const launched = [
      "env",
      "SAMPLE_PASSWORD=not-real-aardvark",
      "claude",
      "--model",
      "claude-sonnet-4-6",
      "--api-key",
      "not-real-badger",
      "--token=not-real-capybara",
      "--effort=medium",
      "--dangerously-skip-permissions",
      "please repaint the imaginary lighthouse",
    ];
    const survivors = ["--model", "claude-sonnet-4-6", "--effort", "medium", "--dangerously-skip-permissions"];
    expect(pickLaunchArgs(launched)).toEqual(survivors);
  });

  it("套着一层虚构启动器时，只认里面的角色名和权限档", () => {
    const launched = [
      "pretend-launcher",
      "exec",
      "seat-seven",
      "--",
      "--agents",
      '{"imaginary":1}',
      "--agent",
      "gardener",
      "--append-system-prompt-file",
      "/made-up/notes.txt",
      "--permission-mode",
      "plan",
      "--settings",
      "/made-up/prefs.json",
    ];
    expect(pickLaunchArgs(launched)).toEqual(["--agent", "gardener", "--permission-mode", "plan"]);
  });

  it("取值不合格的参数整对丢掉", () => {
    const launched = ["claude", "--model", "two words", "--effort", "enormous", "--permission-mode", "whenever"];
    expect(pickLaunchArgs(launched)).toEqual([]);
  });

  it("参数后面缺了取值就不留", () => {
    expect(pickLaunchArgs(["claude", "--agent"])).toEqual([]);
  });

  it("一个参数都没有时给空清单", () => {
    expect(pickLaunchArgs([])).toEqual([]);
  });
});

describe("readSessionIdFromArgs：从启动参数里认对话编号（#1380）", () => {
  it("分开写的编号认得出", () => {
    const found = readSessionIdFromArgs(["claude", "--session-id", PRETEND_SESSION]);
    expect(found).toBe(PRETEND_SESSION);
  });

  it("等号连写的续聊编号认得出", () => {
    const found = readSessionIdFromArgs(["claude", "--resume=12121212-3434-4565-8787-909090909090"]);
    expect(found).toBe(PRETEND_SESSION);
  });

  it("续聊后面跟的是搜索词就当没有", () => {
    const found = readSessionIdFromArgs(["claude", "--resume", "purple teapot"]);
    expect(found).toBeNull();
  });

  it("开场白里提到参数名不算数", () => {
    const found = readSessionIdFromArgs(["claude", "explain what --session-id means"]);
    expect(found).toBeNull();
  });
});

describe("buildClosedRecord：关人时记进花名册的那一份（#1380）", () => {
  const stamp = "1999-12-31T23:59:59.000Z";
  const shared = { issueNumber: 7, closedAt: stamp };

  it("启动参数盖过标签，现查到的编号盖过参数里的", () => {
    const argv = ["claude", "--model", "claude-sonnet-4-6", "--effort", "high", "--session-id", PRETEND_SESSION];
    const labels = { "orca.model": "claude-sonnet-4-5", "orca.effort": "medium", "orca.provider": "gemini" };
    const record = buildClosedRecord({
      ...shared,
      member: {},
      sessionId: OTHER_PRETEND_SESSION,
      terminal: { argv, labels, cwd: "/imaginary/desk" },
    });
    expect(record).toEqual({
      cwd: "/imaginary/desk",
      sessionId: OTHER_PRETEND_SESSION,
      aiProgram: "gemini",
      model: "claude-sonnet-4-6",
      effort: "high",
      launchArgs: ["--model", "claude-sonnet-4-6", "--effort", "high"],
      issueNumber: 7,
      closedAt: stamp,
    });
  });

  it("参数里没写就退到标签和花名册，什么都没有就记空", () => {
    const tagged = buildClosedRecord({
      ...shared,
      member: { aiProgram: "codex" },
      sessionId: null,
      terminal: { argv: ["claude"], labels: { "orca.model": "claude-sonnet-4-5", "orca.effort": "medium" }, cwd: "/imaginary/shelf" },
    });
    expect(tagged).toMatchObject({ model: "claude-sonnet-4-5", effort: "medium", aiProgram: "codex", sessionId: null });

    const blank = buildClosedRecord({
      ...shared,
      member: {},
      sessionId: null,
      terminal: { argv: ["zsh"], labels: {}, cwd: "/imaginary/drawer" },
    });
    expect(blank).toEqual({
      cwd: "/imaginary/drawer",
      launchArgs: [],
      aiProgram: null,
      model: null,
      effort: null,
      sessionId: null,
      issueNumber: 7,
      closedAt: stamp,
    });
  });
});
