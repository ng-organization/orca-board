import { describe, expect, it } from "vitest";
import { hasUnscrubbedHomePath } from "@orca-board/contract";
import {
  sanitizeFilePath,
  sanitizeTerminalTitle,
  scrubHomePaths,
} from "./path-scrubber.ts";

const LINUX_HOME = "/home/zed7";
const MAC_HOME = "/Users/zed7";

describe("path-scrubber: 前面带 ./、../ 的主目录路径 (#1825-1)", () => {
  const relativeHomeCases = [
    { label: "../home/zed7", input: "cat ../home/zed7/a.txt", homeDir: LINUX_HOME },
    { label: "../../Users/zed7", input: "cat ../../Users/zed7/a.txt", homeDir: MAC_HOME },
    { label: ".././home/zed7", input: "cat .././home/zed7/a.txt", homeDir: LINUX_HOME },
    { label: "./../Users/zed7", input: "cat ./../Users/zed7/a.txt", homeDir: MAC_HOME },
  ] as const;

  it.each(relativeHomeCases)(
    "给主目录时（$label）：去掉账号名、不拼出 ..~，且两处判断对得上",
    ({ input, homeDir }) => {
      expect(hasUnscrubbedHomePath(input)).toBe(true);

      const scrubbed = scrubHomePaths(input, homeDir);
      expect(scrubbed).not.toContain("zed7");
      expect(scrubbed).not.toContain("..~");
      expect(hasUnscrubbedHomePath(scrubbed)).toBe(false);

      const filePath = sanitizeFilePath(input, homeDir);
      expect(filePath).not.toBeNull();
      expect(filePath).not.toContain("zed7");
      expect(filePath).not.toContain("..~");

      const title = sanitizeTerminalTitle(input, homeDir);
      expect(title).not.toBeNull();
      expect(title).not.toContain("zed7");
      expect(title).not.toContain("..~");
    },
  );

  it.each(relativeHomeCases)(
    "不给主目录时（$label）：去掉账号名、不拼出 ..~，且两处判断对得上",
    ({ input }) => {
      expect(hasUnscrubbedHomePath(input)).toBe(true);

      const scrubbed = scrubHomePaths(input);
      expect(scrubbed).not.toContain("zed7");
      expect(scrubbed).not.toContain("..~");
      expect(hasUnscrubbedHomePath(scrubbed)).toBe(false);

      const filePath = sanitizeFilePath(input);
      expect(filePath).not.toBeNull();
      expect(filePath).not.toContain("zed7");
      expect(filePath).not.toContain("..~");

      const title = sanitizeTerminalTitle(input);
      expect(title).not.toBeNull();
      expect(title).not.toContain("zed7");
      expect(title).not.toContain("..~");
    },
  );

  it.each([
    "homepage/x",
    "../home/",
    "src/home/index.ts",
  ])("守住普通相对路径，不误换：%s", (input) => {
    expect(scrubHomePaths(input, LINUX_HOME)).toBe(input);
    expect(scrubHomePaths(input)).toBe(input);
  });
});

describe("path-scrubber: 拼进目录名里的自己主目录账号名 (#1825-3)", () => {
  it.each([
    {
      label: "Linux /tmp/claude",
      input: "/tmp/claude/-home-zed7-project-demo/tasks",
      homeDir: LINUX_HOME,
    },
    {
      label: "Linux ~/.claude/projects",
      input: "~/.claude/projects/-home-zed7-demo/a.jsonl",
      homeDir: LINUX_HOME,
    },
    {
      label: "macOS /tmp/claude",
      input: "/tmp/claude/-Users-zed7-project-demo/tasks",
      homeDir: MAC_HOME,
    },
    {
      label: "macOS ~/.claude/projects",
      input: "~/.claude/projects/-Users-zed7-demo/a.jsonl",
      homeDir: MAC_HOME,
    },
  ])("认出使用者自己主目录拼成的目录名（$label），不露出账号名", ({ input, homeDir }) => {
    const scrubbed = scrubHomePaths(input, homeDir);
    expect(scrubbed).not.toContain("zed7");

    const filePath = sanitizeFilePath(input, homeDir);
    expect(filePath).not.toBeNull();
    expect(filePath).not.toContain("zed7");

    const title = sanitizeTerminalTitle(input, homeDir);
    expect(title).not.toBeNull();
    expect(title).not.toContain("zed7");
  });

  it.each([
    { label: "-home-page", input: "-home-page", homeDir: LINUX_HOME },
    { label: "my-home-zed7-tools", input: "my-home-zed7-tools", homeDir: LINUX_HOME },
    {
      label: "Linux 他人账号",
      input: "/tmp/claude/-home-other9-project-demo/tasks",
      homeDir: LINUX_HOME,
    },
    {
      label: "macOS 他人账号",
      input: "~/.claude/projects/-Users-other9-demo/a.jsonl",
      homeDir: MAC_HOME,
    },
  ])("守住普通词和他人账号拼成的串，不误换（$label）", ({ input, homeDir }) => {
    expect(scrubHomePaths(input, homeDir)).toBe(input);
  });
});
