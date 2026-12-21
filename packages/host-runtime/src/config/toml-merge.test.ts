import { expect, it } from "vitest";
import { findTomlPathLine, mergeConfigRecords, parseTomlKeyPath } from "./toml-merge.ts";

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
