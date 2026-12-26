import { describe, expect, it } from "vitest";
import * as hostRuntime from "../index.ts";
import * as dataLocations from "./data-locations.ts";
import * as ownerCopy from "./owner-copy.ts";

const HOME = "/virtual/home";
const XDG_DATA_HOME = "/virtual/xdg-data";
const ORCA_HOME = "/virtual/orca-home";
const ISOLATED_ENV: Readonly<Record<string, string>> = { HOME, XDG_DATA_HOME, ORCA_HOME };

const PATH_HELPER_NAME = /^(?:resolve|get|derive)/u;
const INSTALL_TOPIC = /install|launcher|shim|bin/iu;
const MAX_DEPTH = 3;

type Callable = Parameters<typeof Reflect.apply>[0];
type CallOutcome = { readonly value: unknown } | { readonly error: unknown };

function exportedValues(ns: object): { readonly name: string; readonly value: unknown }[] {
  return Object.keys(ns).map((name) => {
    const value: unknown = Reflect.get(ns, name);
    return { name, value };
  });
}

function pathHelpers(): Callable[] {
  const candidates = [
    ...exportedValues(dataLocations).filter((item) => PATH_HELPER_NAME.test(item.name)),
    ...exportedValues(ownerCopy).filter((item) => PATH_HELPER_NAME.test(item.name)),
    ...exportedValues(hostRuntime).filter((item) => PATH_HELPER_NAME.test(item.name) && INSTALL_TOPIC.test(item.name)),
  ];
  const helpers = new Set<Callable>();
  for (const { value } of candidates) {
    if (typeof value === "function") helpers.add(value);
  }
  return [...helpers];
}

function safeCall(fn: Callable, args: readonly unknown[]): CallOutcome {
  try {
    const value: unknown = Reflect.apply(fn, undefined, args);
    return { value };
  } catch (err: unknown) {
    return { error: err };
  }
}

function collectStrings(value: unknown, depth: number, out: Set<string>): void {
  if (typeof value === "string") {
    out.add(value);
    return;
  }
  if (depth <= 0 || value === null || typeof value !== "object") return;
  for (const item of Object.values(value)) collectStrings(item, depth - 1, out);
}

function resolvedPaths(env: Readonly<Record<string, string>>): Set<string> {
  const shapes: readonly (readonly unknown[])[] = [[{ env }], [{ env, homeDir: HOME }], [env], [env, HOME]];
  const out = new Set<string>();
  for (const helper of pathHelpers()) {
    for (const args of shapes) {
      const outcome = safeCall(helper, args);
      if ("value" in outcome) collectStrings(outcome.value, MAX_DEPTH, out);
    }
  }
  return out;
}

describe("#825 AC4 统一 ORCA_INSTALL_ROOT 与隔离路径跟随", () => {
  it("#825 AC4 导出单一程序安装根环境变量常量，值是 ORCA_INSTALL_ROOT", () => {
    const exported = [...exportedValues(dataLocations), ...exportedValues(hostRuntime)].map((item) => item.value);
    expect(exported).toContain("ORCA_INSTALL_ROOT");
  });

  it.each([
    { label: "安装根", expected: [`${ORCA_HOME}/install`] },
    { label: "启动器目录（含 orca）", expected: [`${ORCA_HOME}/bin`, `${ORCA_HOME}/bin/orca`] },
    { label: "替身安装目录", expected: [`${ORCA_HOME}/shims`] },
  ])("#825 AC4 设了 ORCA_HOME 时，$label 自动落在 ORCA_HOME 下（$expected），不指向默认家目录", ({ expected }) => {
    const paths = resolvedPaths(ISOLATED_ENV);
    expect(expected.some((candidate) => paths.has(candidate))).toBe(true);
  });
});
