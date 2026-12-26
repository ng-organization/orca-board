import { expect, it } from "vitest";
import { resolveGitCommandSync } from "../index.ts";

it.each([
  ["merge", "--file", "--", "-s", "zzstrat", "topic"],
  ["merge", "--file", "--", "-szzstrat", "topic"],
  ["merge", "topic", "--file", "--", "--strategy=zzstrat"],
  ["grep", "-e", "--", "-O./zzprog"],
  ["grep", "-ne", "--", "-O./zzprog"],
  ["grep", "-e", "--", "--open-files-in-pager=./zzprog"],
])("判定层拒绝：写法 %#", (...args) => {
  expect(resolveGitCommandSync(args)).toMatchObject({ kind: "deny" });
});

it.each([
  ["merge", "--file", "m.txt", "topic"],
  ["merge", "--file=m.txt", "-s", "ort", "topic"],
  ["merge", "-F", "m.txt", "topic"],
  ["grep", "-e", "x", "--", "a.txt"],
  ["commit", "-m", "x", "--", "a.txt"],
  ["log", "--decorate", "--", "a.txt"],
  ["log", "--oneline", "--", "-x"],
  ["grep", "-n", "--", "-x"],
  ["grep", "note", "--", "-x"],
])("判定层放行：git %s %s %s %s", (...args) => {
  expect(resolveGitCommandSync(args)).toMatchObject({ kind: "passthrough" });
});
