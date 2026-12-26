import { expect, it } from "vitest";
import {
  LOCAL_MACHINE_CODE,
  ProjectIdSchema,
  buildRemoteProjectAliasTargets,
  deriveRemoteProjectId,
  mergeAndResolveRemoteAliases,
  resolveRemoteAliases,
  resolveRemoteOriginIdentity,
  resolveRemoteProjectAlias,
  sanitizeConfigKeySegment,
} from "../index.ts";

it("flattens acyclic alias chains to the final canonical target", () => {
  const result = resolveRemoteAliases({
    "https://github.com/org-a/repo.git": "git@github.com:org-b/repo.git",
    "ssh://git@github.com/Org-B/Repo": "https://github.com/org-c/repo-final.git",
  });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.aliases).toEqual({
    "github.com/org-a/repo": "github.com/org-c/repo-final",
    "github.com/org-b/repo": "github.com/org-c/repo-final",
  });
  const targets = buildRemoteProjectAliasTargets(result.aliases);
  const oldId = deriveRemoteProjectId("https://github.com/org-a/repo");
  const finalId = deriveRemoteProjectId("https://github.com/org-c/repo-final");
  expect(oldId).not.toBeNull();
  expect(finalId).not.toBeNull();
  if (oldId === null || finalId === null) return;
  expect(targets.get(oldId)).toEqual({ id: finalId, name: "repo-final" });
});

it("allows a later layer to override a default alias using a different URL spelling", () => {
  const result = mergeAndResolveRemoteAliases([
    {
      source: "defaults.toml",
      entries: {
        "https://github.com/org-a/repo": "https://github.com/org-b/repo",
      },
    },
    {
      source: "config.toml",
      entries: {
        "git@github.com:Org-A/Repo.git": "https://github.com/org-c/repo.git",
      },
    },
  ]);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.aliases).toEqual({
    "github.com/org-a/repo": "github.com/org-c/repo",
  });
  expect(result.mergedRaw).toEqual({
    "git@github.com:Org-A/Repo.git": "https://github.com/org-c/repo.git",
  });
});

it("rejects self-loops, override-induced self-loops, and conflicting duplicate normalized keys", () => {
  const selfLoop = resolveRemoteAliases({
    "https://github.com/org-a/repo.git": "git@github.com:Org-A/Repo",
  });
  expect(selfLoop.ok).toBe(false);

  const overrideSelfLoop = mergeAndResolveRemoteAliases([
    {
      source: "defaults.toml",
      entries: { "https://github.com/org-a/repo": "https://github.com/org-b/repo" },
    },
    {
      source: "config.toml",
      entries: { "git@github.com:org-a/repo.git": "https://github.com/org-a/repo" },
    },
  ]);
  expect(overrideSelfLoop).toMatchObject({
    ok: false,
    issues: [{ source: "config.toml" }],
  });

  const conflict = resolveRemoteAliases({
    "https://github.com/org-a/repo": "https://github.com/org-b/repo",
    "git@github.com:org-a/repo.git": "https://github.com/org-c/repo",
  });
  expect(conflict.ok).toBe(false);
});

it("resolves aliased remote project IDs and passes through null, local, and unaliased IDs", () => {
  const resolvedAliases = resolveRemoteAliases({
    "https://github.com/org-a/old-repo.git": "https://github.com/org-b/new-repo.git",
  });
  expect(resolvedAliases.ok).toBe(true);
  if (!resolvedAliases.ok) return;
  const targets = buildRemoteProjectAliasTargets(resolvedAliases.aliases);
  const oldId = deriveRemoteProjectId("https://github.com/org-a/old-repo");
  const newId = deriveRemoteProjectId("https://github.com/org-b/new-repo");
  const otherRemoteId = deriveRemoteProjectId("https://github.com/org-c/other-repo");
  const localId = ProjectIdSchema.parse(`local:${LOCAL_MACHINE_CODE}:0123456789abcdef`);
  expect(oldId).not.toBeNull();
  expect(newId).not.toBeNull();
  expect(otherRemoteId).not.toBeNull();
  if (oldId === null || newId === null || otherRemoteId === null) return;

  expect(resolveRemoteProjectAlias(oldId, "old-repo", targets)).toEqual({
    projectId: newId,
    projectName: "new-repo",
  });
  expect(resolveRemoteProjectAlias(otherRemoteId, "other-repo", targets)).toEqual({
    projectId: otherRemoteId,
    projectName: "other-repo",
  });
  expect(resolveRemoteProjectAlias(localId, "local-dir", targets)).toEqual({
    projectId: localId,
    projectName: "local-dir",
  });
  expect(resolveRemoteProjectAlias(null, null, targets)).toEqual({
    projectId: null,
    projectName: null,
  });
});

it.each([
  {
    label: "HTTPS password containing unescaped slash",
    badUrl: "https://alice:abc/xyz@localhost:3000/a/b.git",
    secrets: ["alice", "abc/xyz"],
  },
  {
    label: "missing scheme with userinfo",
    badUrl: "alice:tok@localhost/org/repo",
    secrets: ["alice", "tok"],
  },
])("does not echo malformed credential-bearing URLs in resolveRemoteAliases errors ($label)", ({
  badUrl,
  secrets,
}) => {
  const asSource = resolveRemoteAliases({
    [badUrl]: "https://localhost:3000/a/b",
  });
  expect(asSource.ok).toBe(false);
  if (asSource.ok) return;
  const sourceMessage = asSource.issues[0]?.message ?? "";
  for (const secret of secrets) {
    expect(sourceMessage).not.toContain(secret);
  }
  expect(sanitizeConfigKeySegment(asSource.issues[0]?.key ?? "")).toBe(
    "<redacted-key>",
  );

  const asTarget = resolveRemoteAliases({
    "https://localhost:3000/a/b": badUrl,
  });
  expect(asTarget.ok).toBe(false);
  if (asTarget.ok) return;
  const targetMessage = asTarget.issues[0]?.message ?? "";
  for (const secret of secrets) {
    expect(targetMessage).not.toContain(secret);
  }
});

it("resolveRemoteOriginIdentity 未命中别名时 aliasName 为 null，命中时返回目标仓库名", () => {
  const resolvedAliases = resolveRemoteAliases({
    "https://github.com/org-a/old-repo.git": "https://github.com/org-b/new-repo.git",
  });
  expect(resolvedAliases.ok).toBe(true);
  if (!resolvedAliases.ok) return;
  expect(resolveRemoteOriginIdentity("https://github.com/org-c/DirectCase.git", resolvedAliases.aliases)?.aliasName).toBeNull();
  expect(resolveRemoteOriginIdentity("https://github.com/org-a/old-repo.git", resolvedAliases.aliases)?.aliasName).toBe("new-repo");
});
