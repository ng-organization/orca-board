import { expect, it } from "vitest";
import { isHarmlessJqProgram } from "./jq-program.ts";

it.each([
  ".title", ".comments[].body", "{number, title}", "{number, title: .name, count: (.items | length)}",
  '{"env": .x, env, state}', ".[] | select(.state == \"OPEN\") | {id, labels: [.labels[].name]}",
  ". as $item | $item.name", '"\\(.number) \\(.title)"', "sort_by(.at) | first",
  '.jobs[] | "env \\(.name)\\n"', '"a \\("b \\(.c) env") d"', '"a) env ("', '{"env": "\\(.x) env", n: 1}',
  "{a: if .x then 1 else 2 end, env}", "{if: 1, env: 2}",
])("收：只处理交给它的数据｜%s", (program) => {
  expect(isHarmlessJqProgram(program)).toBe(true);
});

it.each([
  "env", "$ENV", "env.HOME", "{env: env}", "{a: env, b}", "{a: 1, b: env}", "{(env): 1}", "[env, 1]", "{a: [env, 1]}",
  "{$ENV}", "{a: .x | env}", "{a} , env", '"\\(env)"', '"a \\("b \\(env)")"', '"\\(.a)" + env', '"\\((.a)) \\(env)"',
  '"\\("x") " + env + "a"', '"\\\\" , env', "$__prog_args", ". ) , env", "input_filename", 'include "x"; .', "{a: $ENV}",
  "{a: if .x then 1, env else 2 end}", "if .x then env else 1 end", ". # , env", "{a: 1 # x\n, env}", ".a ` env",
  "..env", ". env", '\\"env', '"open', "(.a", '"\\(.a"',
])("不收：能读到别处的东西、没写完，或者不认识｜%s", (program) => {
  expect(isHarmlessJqProgram(program)).toBe(false);
});

const NESTS: readonly (readonly [open: string, close: string])[] = [
  ["(", ")"], ["[", "]"], ["{a:", "}"], ["if . then ", " else . end"], ['"\\(', ')"'], ['([{a:', "}])"],
];

it.each(NESTS)("套得不深的照收，超过 50 层不收｜%s", (open, close) => {
  const nested = (depth: number): string => `${open.repeat(depth)}1${close.repeat(depth)}`;
  const levels = open === "([{a:" ? 3 : 1;
  expect(isHarmlessJqProgram(nested(Math.floor(50 / levels)))).toBe(true);
  expect(isHarmlessJqProgram(nested(Math.floor(50 / levels) + 1))).toBe(false);
  expect(isHarmlessJqProgram(nested(20_000))).toBe(false);
});

it.each(["try ", "-", "def map: ", "try 1 catch "])("不用收尾也能一层套一层的，一样有上限｜%s", (prefix) => {
  expect(isHarmlessJqProgram(`${prefix.repeat(50)}1`)).toBe(true);
  expect(isHarmlessJqProgram(`${prefix.repeat(51)}1`)).toBe(false);
});

it("并排写的不算套：长但平的程序照收", () => {
  expect(isHarmlessJqProgram(Array.from({ length: 200 }, () => "[.a] | {b} | (.c)").join(" | "))).toBe(true);
});

it.each<{ readonly word: string; readonly nested: (depth: number) => string }>([
  { word: "elif", nested: (depth) => `if . then 1 ${"elif . then 1 ".repeat(depth)}else 1 end` },
  { word: "as", nested: (depth) => `${". as $x | ".repeat(depth)}1` },
  { word: "reduce", nested: (depth) => `${"reduce ".repeat(depth)}1${" as $x (0;1)".repeat(depth)}` },
])("elif、as、reduce 套着写也有上限｜$word", ({ nested }) => {
  expect(isHarmlessJqProgram(nested(49))).toBe(true);
  expect(isHarmlessJqProgram(nested(51))).toBe(false);
});
