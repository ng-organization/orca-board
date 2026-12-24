import { expect, it } from "vitest";
import { routeOf } from "./route-command-test-fixture.ts";

// 标准 1：同一条命令换引号、换空白、换行续写，走哪一路、要不要附提示都不变。写法是成批生成的。

/** 走各条路、要和不要提示的代表命令。基础写法里不带反斜杠。 */
const COMMANDS: readonly string[] = [
  "gh pr view 12 --json title | head -n 5",
  "cd /work/repo && gh pr checks 12 2>&1 || echo no ; true",
  "gh pr diff 12 >/dev/null 2>&1 && git ls-remote origin main",
  "gh pr view 12 --json title --jq '.title' | grep -e ok",
  "orca agents list --json | jq . | sort -u",
  "gh pr merge 12 --squash",
  "git push origin feat/a",
  "security list-keychains",
  "git fetch origin main",
  "git -C x fetch origin",
  "git pull $X",
  "git clone https://github.com/acme/widget",
  "git ls-remote --heads origin",
  "gh pr view $X",
  "gh pr view \"$X\" --json title",
  "x=$(gh pr view 12) ; echo \"$x\"",
  "gh pr view 12 > a.txt",
  "orca agents list > a.txt",
  "cat README.md && gh pr view 12",
  "cat a.md | orca work-group report --stdin",
  "echo hi # gh pr view\ntrue",
  "cat README.md",
  "git status && git log -3",
  "echo highlight ghost",
  "gh pr view 12 &",
];

/** 引号串、空白和其余的词。 */
const TOKEN = /'[^']*'|"[^"]*"|#[^\n]*|\n|[^ \n]+/gu;
/** 加引号不改意思的词。 */
const LITERAL = /^(?!=)[\w./:@,%+=-]+$/u;

const QUOTINGS: readonly ((word: string) => string)[] = [
  (word) => `'${word}'`,
  (word) => `"${word}"`,
  (word) => word.replaceAll(/[^]/gu, "\\$&"),
  (word) => `${word.slice(0, 1)}''${word.slice(1)}`,
  (word) => `${word.slice(0, -1)}"${word.slice(-1)}"`,
];

/** 每个能换的词单独换一次，再全部一起换。 */
function quoted(command: string): string[] {
  const tokens: readonly string[] = command.match(TOKEN) ?? [];
  const canQuote = (token: string): boolean => LITERAL.test(token) && !/^\d*>|^\w+=/u.test(token);
  return QUOTINGS.flatMap((quote) => [
    ...tokens.flatMap((token, index) => (canQuote(token) ? [tokens.with(index, quote(token)).join(" ")] : [])),
    tokens.map((token) => (canQuote(token) ? quote(token) : token)).join(" "),
  ]);
}

function spaced(command: string): string[] {
  const tokens: readonly string[] = command.match(TOKEN) ?? [];
  const joined = ["  ", "\t", " \t "].map((blank) => tokens.join(blank));
  return [...joined, `  ${command}  `, `\n${command}\n`, `\t${command}\t`, command.replaceAll(/(\|\||&&|\|) /gu, "$1\n  ")];
}

/** 反斜杠加换行在字里面和空白旁边等于没有；单引号里、注释里、两个符号中间和 `2>&1` 里面不是。 */
function continued(command: string): string[] {
  const literal = [...command.matchAll(/'[^']*'|#[^\n]*|2>&1/gu)];
  const inside = (at: number): boolean =>
    literal.some(({ index, 0: text }) => at > index && (text.startsWith("#") ? at <= index + text.length : at < index + text.length));
  return Array.from(Array.from({ length: command.length + 1 }).keys())
    .filter((at) => !inside(at) && !/[;|&<>]{2}/u.test(command.slice(at - 1, at + 1)))
    .map((at) => `${command.slice(0, at)}\\\n${command.slice(at)}`);
}

const judge = (command: string): string => {
  const { route, needsHint } = routeOf(command, { judgePush: () => "ask" });
  return `${route} ${String(needsHint)}`;
};

it.each([
  { name: "换引号", respell: quoted },
  { name: "换空白", respell: spaced },
  { name: "换行续写", respell: continued },
])("标准 1：$name，路和提示都不变", ({ respell }) => {
  const changed = COMMANDS.flatMap((command) =>
    respell(command).flatMap((spelling) =>
      judge(spelling) === judge(command) ? [] : [`${judge(command)} → ${judge(spelling)}｜${JSON.stringify(spelling)}`],
    ),
  );
  expect(changed.slice(0, 40)).toEqual([]);
});
