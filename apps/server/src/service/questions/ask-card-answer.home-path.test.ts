import { expect, it } from "vitest";
import { findOfferableCard } from "./ask-card-answer.ts";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";

const HOME = "/home/zed7";
const DESCRIPTION_ROW = "\n       只推分支、开草稿 PR，等你看过再说\n";

function offeredWith(description: string): boolean {
  const screen = claudeScreen("single");
  expect(screen).toContain(DESCRIPTION_ROW);
  const edited = screen.replace(DESCRIPTION_ROW, () => `\n       ${description}\n`);
  return findOfferableCard(
    edited,
    "answer: 这次修复要合到哪个分支（main 还是 release）？ (main（主干） · release-2026-12 · 先不合，开草稿 PR)",
    HOME,
  ) !== null;
}

it.each([
  { own: `gcc -I${HOME}/include x.c`, plain: "gcc -I/opt/zed/include x.c" },
  { own: `cat /mnt/disk${HOME}/a`, plain: "cat /mnt/disk/opt/zed/a" },
])("提问卡的选项里有自己的主目录时照旧不给点：$own", ({ own, plain }) => {
  expect(offeredWith(plain)).toBe(true);
  expect(offeredWith(own)).toBe(false);
});
