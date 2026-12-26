import { expect, it } from "vitest";
import { resolveShimsInstallDir } from "../index.ts";

const HOME = "/virtual/home";

it("#279 1 没设 XDG_DATA_HOME 时默认位置是 <HOME>/.local/share/orca-board-shims", () => {
  expect(resolveShimsInstallDir({ env: { HOME } })).toBe(`${HOME}/.local/share/orca-board-shims`);
  expect(resolveShimsInstallDir({ env: { HOME, XDG_DATA_HOME: "" } })).toBe(
    `${HOME}/.local/share/orca-board-shims`,
  );
  expect(resolveShimsInstallDir({ env: { HOME, XDG_DATA_HOME: "   " } })).toBe(
    `${HOME}/.local/share/orca-board-shims`,
  );
});

it("#279 1 设了绝对路径的 XDG_DATA_HOME 时默认位置是 <XDG_DATA_HOME>/orca-board-shims", () => {
  expect(resolveShimsInstallDir({ env: { HOME, XDG_DATA_HOME: "/virtual/xdg-data" } })).toBe(
    "/virtual/xdg-data/orca-board-shims",
  );
});

it("#279 1 设了相对路径的 XDG_DATA_HOME 时按没设算", () => {
  expect(resolveShimsInstallDir({ env: { HOME, XDG_DATA_HOME: "rel-xdg-data" } })).toBe(
    `${HOME}/.local/share/orca-board-shims`,
  );
  expect(resolveShimsInstallDir({ env: { HOME, XDG_DATA_HOME: "./rel" } })).toBe(
    `${HOME}/.local/share/orca-board-shims`,
  );
});

it("#279 1 设了 ORCA_HOME 默认位置也不变（账号级，不跟 ORCA_HOME 走）", () => {
  expect(resolveShimsInstallDir({ env: { HOME, ORCA_HOME: "/virtual/orca-home" } })).toBe(
    `${HOME}/.local/share/orca-board-shims`,
  );
  expect(
    resolveShimsInstallDir({
      env: { HOME, XDG_DATA_HOME: "/virtual/xdg-data", ORCA_HOME: "/virtual/orca-home" },
    }),
  ).toBe("/virtual/xdg-data/orca-board-shims");
});

it("#279 1 新位置不在 orca 那份的数据目录里面（是它的兄弟目录）", () => {
  const cases: readonly Readonly<Record<string, string>>[] = [
    { HOME },
    { HOME, XDG_DATA_HOME: "/virtual/xdg-data" },
  ];
  for (const env of cases) {
    const shimsDir = resolveShimsInstallDir({ env });
    const dataHome = env["XDG_DATA_HOME"] ?? `${HOME}/.local/share`;
    const orcaDataDir = `${dataHome}/orca-board`;
    expect(shimsDir === orcaDataDir || shimsDir.startsWith(`${orcaDataDir}/`)).toBe(false);
  }
});
