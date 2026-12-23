import { expect, it } from "vitest";
import { UnsupportedSyntax, splitCommand } from "./split-command.ts";

it.each([
  ["a 1 | b 2 && c; d\ne || f", [[["a", "1"], ["b", "2"]], [["c"]], [["d"]], [["e"]], [["f"]]]],
  ["a '' \"\" x", [[["a", "", "", "x"]]]],
  ["a \"\\\\ \\\" \\$ \\` \\n b\\\nc\"", [[["a", "\\ \" $ ` \\n bc"]]]],
  ["a b\\ c \\# '#'", [[["a", "b c", "#", "#"]]]],
  ["a b \\\n# c ; d\ne", [[["a", "b"]], [["e"]]]],
  ["a # it's \\\nb", [[["a"]], [["b"]]]],
  ["a | # c\n\n b", [[["a"], ["b"]]]],
  [">/dev/null a 2>&1 1>'/dev/null' &> \\\n /dev/null", [[["a"]]]],
  ["a 2\\\n>/dev/null", [[["a", "2"]]]],
  ["a '\\\n' \\\\\n b", [[["a", "\\\n", "\\"]], [["b"]]]],
  ["echo ===== x==y", [[["echo", "=====", "x==y"]]]],
  ["a x''=y ''\\=y 5 &>/dev/null", [[["a", "x=y", "=y", "5"]]]],
])("拆得开：%s", (source, pipelines) => {
  expect(splitCommand(source)).toEqual(pipelines);
});

it.each([
  "a#b", "a'b'#c", "a 12>/dev/null", "a b>/dev/null", "a '2'>/dev/null", "a |& b", "a |\\\n| b", "a &\\\n& b", "a 2>\\\n&1", "a; ; b",
  "a ^b", "a b~", "a {b}", "a 'b\u{0}c'", "a \rb", "a >&2", "a > \\\n b", "if a\nthen\nb\nfi", "a >/dev/null!", "a &&", "a | ",
  "a 5&>/dev/null b", "a 2>&1&>/dev/null", "a ''=evil", 'a ""=evil', "a ''\\\n=evil", "''\"\"=evil",
])("bash 和 zsh 读法不同、写文件、没写完的，拆不开：%j", (source) => {
  expect(() => splitCommand(source)).toThrow(UnsupportedSyntax);
});
