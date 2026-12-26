import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRealVerifyEnv } from "@orca-board/host-runtime";
import { expect, it } from "vitest";

type EnvRecord = Readonly<Record<string, string | undefined>>;

const SESSION_NAME_RE = /^[a-z0-9-]+$/u;
const BASE = join(tmpdir(), "orca-verify-223-unit");
const OUTER: EnvRecord = {
  PATH: "/usr/bin:/bin",
  HOME: join(BASE, "home"),
  XDG_CONFIG_HOME: join(BASE, "config"),
  XDG_STATE_HOME: join(BASE, "state"),
  XDG_RUNTIME_DIR: join(BASE, "run"),
};
const INSTANCES = ["default", "qa-1", "judge223", "a", "a-very-long-instance-name-for-a-verification-run-0123456789"];

function verifyDir(instance: string): string {
  return join(BASE, "cache", "orca-board-verify", instance);
}

function verifyEnv(instance: string, extra: EnvRecord = {}): EnvRecord {
  return buildRealVerifyEnv(verifyDir(instance), { ...OUTER, ...extra });
}

function sessionOf(instance: string, extra: EnvRecord = {}): string | undefined {
  return verifyEnv(instance, extra)["HC_SESSION"];
}

it("#223 1 不设 HC_SESSION：验证环境里的 HC_SESSION 是非空的会话名，不是 default，只含小写字母、数字、短横线", () => {
  const sessions = Object.fromEntries(INSTANCES.map((name) => [name, sessionOf(name)]));
  const bad = Object.entries(sessions).filter(([, s]) => s === undefined || s === "default" || !SESSION_NAME_RE.test(s));
  expect(bad, JSON.stringify(sessions)).toEqual([]);
});

it.each(["default", "someone-else"])("#223 2 外面传 HC_SESSION=%s：验证环境里换成本实例会话（跟不设时同一个），不是外面的值", (outer) => {
  const replaced = INSTANCES.map((name) => ({ name, outer: sessionOf(name, { HC_SESSION: outer }), unset: sessionOf(name) }));
  const bad = replaced.filter((r) => r.outer === undefined || r.outer === outer || r.outer !== r.unset);
  expect(bad, JSON.stringify(replaced)).toEqual([]);
});

it("#223 3 外面带 HC_SOCKET、HC_TERMINAL_SOCKET（指向代表 default 的 socket）：验证环境里没有这两个变量", () => {
  const socket = join(BASE, "run", "herdr-core", "default.sock");
  const env = verifyEnv("qa-1", { HC_SOCKET: socket, HC_TERMINAL_SOCKET: socket, HC_SESSION: "default" });
  expect({ HC_SOCKET: env["HC_SOCKET"], HC_TERMINAL_SOCKET: env["HC_TERMINAL_SOCKET"] }).toEqual({
    HC_SOCKET: undefined,
    HC_TERMINAL_SOCKET: undefined,
  });
});

it("#223 4 不同的实例目录拿到的会话名各不相同；同一个实例目录算两次相同", () => {
  const first = INSTANCES.map((name) => sessionOf(name));
  const again = INSTANCES.map((name) => sessionOf(name));
  expect({
    allSet: first.every((s) => s !== undefined && s.length > 0),
    distinct: new Set(first).size,
    sameTwice: again,
  }, JSON.stringify(first)).toEqual({
    allSet: true,
    distinct: INSTANCES.length,
    sameTwice: first,
  });
});
