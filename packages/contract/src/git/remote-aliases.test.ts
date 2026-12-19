import { expect, it } from "vitest";
import {
  buildRemoteProjectAliasTargets,
  deriveRemoteProjectId,
  mergeAndResolveRemoteAliases,
  resolveRemoteAliases,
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
