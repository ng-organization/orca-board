import { expect, it } from "vitest";
import { findTomlPathLine, mergeConfigRecords, parseTomlKeyPath, parseTomlTableHeader } from "./toml-merge.ts";

it("deeply merges plain records and replaces arrays", () => {
  const merged = mergeConfigRecords(
    { server: { host: "127.0.0.1", port: 47821 }, models: [{ role: "worker" }] },
    { server: { port: 50000 }, models: [{ role: "lead" }] },
  );
  expect(merged).toEqual({
    server: { host: "127.0.0.1", port: 50000 },
    models: [{ role: "lead" }],
  });
});

it("locates exact line numbers for scalar fields and array-of-tables fields", () => {
  const toml = [
    "# comment",
    "[server]",
    'host = "0.0.0.0" # inline',
    "[[models]]",
    'role = "worker"',
    "[[models]]",
    'role = "bad"',
  ].join("\n");
  expect(findTomlPathLine(toml, ["server", "host"])).toBe(3);
  expect(findTomlPathLine(toml, ["models", 1, "role"])).toBe(7);
  expect(findTomlPathLine(toml, [])).toBe(1);
});

it("parses and locates quoted TOML table headers and assignment keys", () => {
  expect(parseTomlKeyPath('projects."example/repo"')).toEqual(["projects", "example/repo"]);
  expect(parseTomlKeyPath("projects.'a.b/c'")).toEqual(["projects", "a.b/c"]);
  expect(parseTomlKeyPath('projects."a\\"b"')).toEqual(["projects", 'a"b']);
  expect(parseTomlKeyPath("")).toBeNull();

  const toml = [
    '[projects."other/repo"]',
    'merge_method = "rebase"',
    '[projects."a.b/repo"]',
    '"merge_method" = "squash"',
    "[projects.'single/repo']",
    'merge_method = "merge"',
    '[projects."empty/repo"]',
  ].join("\n");
  expect(findTomlPathLine(toml, ["projects", "other/repo", "merge_method"])).toBe(2);
  expect(findTomlPathLine(toml, ["projects", "a.b/repo", "merge_method"])).toBe(4);
  expect(findTomlPathLine(toml, ["projects", "single/repo", "merge_method"])).toBe(6);
  expect(findTomlPathLine(toml, ["projects", "a.b/repo"])).toBe(4);
  expect(findTomlPathLine(toml, ["projects", "empty/repo"])).toBe(7);
});

it("locates dotted assignment keys and decodes \\uXXXX / \\UXXXXXXXX escaped TOML keys", () => {
  expect(parseTomlKeyPath('"\\u006d\\u0065rge".poll_interval_seconds')).toEqual(["merge", "poll_interval_seconds"]);
  expect(parseTomlKeyPath('"\\U00000070rojects"."example/repo"')).toEqual(["projects", "example/repo"]);
  expect(parseTomlKeyPath('"bad\\uD800"')).toBeNull();
  expect(parseTomlKeyPath('"bad\\u12"')).toBeNull();

  const toml = [
    "# comment",
    "merge.poll_interval_seconds = 0",
    "[projects]",
    '"example/repo".merge_method = "squash"',
    '"\\u006fther/repo".merge_method = "rebase"',
  ].join("\n");
  expect(findTomlPathLine(toml, ["merge", "poll_interval_seconds"])).toBe(2);
  expect(findTomlPathLine(toml, ["projects", "example/repo", "merge_method"])).toBe(4);
  expect(findTomlPathLine(toml, ["projects", "other/repo", "merge_method"])).toBe(5);
});

it("locates exact line numbers for quoted table keys containing dots or slashes", () => {
  expect(parseTomlTableHeader('[main_ahead."org/repo"] # inline')).toEqual({
    isArrayTable: false,
    path: ["main_ahead", "org/repo"],
  });
  expect(parseTomlTableHeader("[main_ahead.'a.b']")).toEqual({
    isArrayTable: false,
    path: ["main_ahead", "a.b"],
  });
  expect(parseTomlTableHeader('[main_ahead."a\\"b\\\\c"]')).toEqual({
    isArrayTable: false,
    path: ["main_ahead", 'a"b\\c'],
  });
  expect(parseTomlTableHeader("[[main_ahead]] # array")).toEqual({
    isArrayTable: true,
    path: ["main_ahead"],
  });

  const toml = [
    "# comment",
    '[main_ahead."org/repo"] # inline',
    'repo_dir = "/srv/repos/demo"',
    "[main_ahead.'a.b']",
    'branch = "bad branch"',
    '[main_ahead."empty.id"]',
  ].join("\n");
  expect(findTomlPathLine(toml, ["main_ahead", "org/repo", "repo_dir"])).toBe(3);
  expect(findTomlPathLine(toml, ["main_ahead", "a.b", "branch"])).toBe(5);
  expect(findTomlPathLine(toml, ["main_ahead", "empty.id"])).toBe(6);
});
