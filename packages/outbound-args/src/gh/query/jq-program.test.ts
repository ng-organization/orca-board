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
