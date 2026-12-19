// 仓库换远端（旧地址 → 新地址）时看板项目身份不断：真起后台（临时 ORCA_HOME、端口 0、假 herdr-core、真 git 仓库），
// 从 `/api/agents` 读分组和 project.id；`lookupRemoteRepo(project.id)` 经议题接口看后台拿哪个远端去问 GitHub。
// 每条都对「自带默认映射」和「用户 config.toml 自定义映射」各跑一遍（标准 3 最后一点：对任意自定义映射成立）。
// 置顶那一条在 server.repo-remote-migration.pin.e2e.test.ts。
import { join } from "node:path";
import { deriveRemoteProjectId } from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import {
  ALIAS_CASES,
  githubProbe,
  pointRecordsAt,
  projectIdOf,
  remotesLookedUp,
  setOrigin,
  settledGroups,
} from "./server-repo-remote-migration-test-fixture.ts";
import { describeGroups, groupOf, groupsHolding, makeRepo, readAgents, withOtherGroupEnv } from "./testing/project-other-group-test-fixture.ts";

const UNRELATED_URL = "https://github.com/other-fixture-org/unrelated-tool.git";

function remoteId(url: string): string {
  const id = deriveRemoteProjectId(url);
  if (id === null) throw new Error(`not a remote URL: ${url}`);
  return id;
}

it.each(ALIAS_CASES)(
  "标准2+标准3（$label）：同一个仓库把 origin 从旧地址换成新地址前后，/api/agents 的 project.id 相同，lookupRemoteRepo 前后都给规范新地址",
  async (c) => {
    const probe = githubProbe();
    let repo = "";
    await withOtherGroupEnv({
      configToml: c.configToml,
      startOptions: { createGithubCliAdapter: probe.factory },
      layout: (root) => {
        repo = makeRepo(join(root, "work", "checkout"), c.oldUrl);
        return [
          { address: "t1", name: "lead", kind: "claude", cwd: repo, parent: null },
          { address: "t2", name: "plain-shell", kind: "shell", cwd: repo, parent: null },
        ];
      },
    }, async ({ boot, stop }) => {
      const before = await boot();
      const beforeId = projectIdOf(await settledGroups(before, ["m1:t1", "m1:t2"]), "m1:t1");
      expect(beforeId, "origin 还是旧地址时就该归到新地址的项目").toBe(remoteId(c.newUrl));
      const lookedUpBefore = await remotesLookedUp(before, probe, beforeId);
      expect(lookedUpBefore.remotes, lookedUpBefore.reply).toEqual([c.canonical]);
      await stop(before);

      setOrigin(repo, c.newUrl);
      const after = await boot();
      const seen = await settledGroups(after, ["m1:t1", "m1:t2"]);
      expect(projectIdOf(seen, "m1:t1")).toBe(beforeId);
      expect(projectIdOf(seen, "m1:t2")).toBe(beforeId);
      const lookedUpAfter = await remotesLookedUp(after, probe, beforeId);
      expect(lookedUpAfter.remotes, lookedUpAfter.reply).toEqual([c.canonical]);
    });
  },
);

it.each(ALIAS_CASES)(
  "标准2+标准3（$label）：两台机器、几个目录分别用旧地址（不同写法）和新地址，/api/agents 合在同一个项目分组；别的仓库照旧分开",
  async (c) => {
    const probe = githubProbe();
    await withOtherGroupEnv({
      configToml: c.configToml,
      machines: { box2: "connected" },
      startOptions: { createGithubCliAdapter: probe.factory },
      layout: (root) => [
        { address: "t1", name: "here-old", kind: "claude", cwd: makeRepo(join(root, "here", "old-checkout"), c.oldUrl), parent: null },
        { address: "t2", name: "here-new", kind: "claude", cwd: makeRepo(join(root, "here", "new-checkout"), c.newUrl), parent: null },
        { address: "box2/t3", name: "box2-old", kind: "claude", cwd: makeRepo(join(root, "box2-disk", "old-checkout"), c.oldUrlAlt), parent: null },
        { address: "box2/t4", name: "box2-new", kind: "shell", cwd: makeRepo(join(root, "box2-disk", "new-checkout"), c.newUrl), parent: null },
        { address: "t5", name: "unrelated", kind: "claude", cwd: makeRepo(join(root, "here", "unrelated"), UNRELATED_URL), parent: null },
      ],
    }, async ({ boot }) => {
      const server = await boot();
      const seen = await settledGroups(server, ["m1:t1", "m1:t2", "m2:t3", "m2:t4", "m1:t5"]);
      const where = describeGroups(seen).join(" ");
      const group = groupOf(seen, "m1:t1");
      expect(typeof group === "string" ? group : group.members, where).toEqual(["m1:t1", "m1:t2", "m2:t3", "m2:t4"]);
      const projectId = projectIdOf(seen, "m1:t1");
      expect(projectId).toBe(remoteId(c.newUrl));
      expect(projectIdOf(seen, "m1:t5"), where).toBe(remoteId(UNRELATED_URL));
      const lookedUp = await remotesLookedUp(server, probe, projectId);
      expect(lookedUp.remotes, lookedUp.reply).toEqual([c.canonical]);
    });
  },
);

it.each(ALIAS_CASES)(
  "标准3（$label）：SQLite agent_records.last_project_id 里遗留的旧 deriveRemoteProjectId(旧地址)（崩溃保留的 AI）归到新 project.id，不裂出旧项目",
  async (c) => {
    const oldId = remoteId(c.oldUrl);
    const newId = remoteId(c.newUrl);
    expect(oldId).not.toBe(newId);
    await withOtherGroupEnv({
      configToml: c.configToml,
      layout: (root) => {
        const repo = makeRepo(join(root, "work", "checkout"), c.newUrl);
        return [
          { address: "t1", name: "lead", kind: "claude", cwd: repo, parent: null },
          { address: "t2", name: "crashed", kind: "claude", cwd: repo, parent: null, crashedAtMs: Date.now() - 60_000 },
        ];
      },
    }, async ({ boot, stop, core }) => {
      const first = await boot();
      await settledGroups(first, ["m1:t1", "m1:t2"]);
      const dbFile = first.config.paths.dbFile;
      await stop(first);
      // 造本单之前的后台写下的记录：那时仓库还用旧地址，记录里的项目号是旧地址算出的。
      pointRecordsAt(dbFile, ["m1:t1", "m1:t2"], oldId, c.oldName);
      // herdr-core 连不上：看板上崩溃保留的 AI 只能照 SQLite 里记的项目摆。
      await core.close();

      const second = await boot();
      const seen = await vi.waitFor(async () => {
        const now = await readAgents(second);
        expect(groupsHolding(now, "m1:t2").length, describeGroups(now).join(" ")).toBe(1);
        return now;
      }, { timeout: 2_500, interval: 25 });
      const where = describeGroups(seen).join(" ");
      expect(projectIdOf(seen, "m1:t2"), where).toBe(newId);
      expect(seen.groups.map((g) => g.id), where).not.toContain(oldId);
    });
  },
);
