import { expect, it } from "vitest";
import {
  LOCAL_MACHINE_CODE,
  ProjectIdSchema,
  buildRemoteProjectAliasTargets,
  deriveRemoteProjectId,
  formatSafeConfigPath,
  mergeAndResolveRemoteAliases,
  redactRemoteUrlCredentials,
  resolveRemoteAliases,
  resolveRemoteProjectAlias,
  sanitizeConfigErrorText,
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
    label: "dotless localhost HTTPS URL with port",
    input: 'Invalid source remote URL "https://alice:tok_secret_987@localhost:3000/a/b.git"',
    expected: 'Invalid source remote URL "https://<redacted>@localhost:3000/a/b.git"',
  },
  {
    label: "dotless internal HTTP URL with token only",
    input: "http://token_only@internal/org/repo",
    expected: "http://<redacted>@internal/org/repo",
  },
  {
    label: "short hostname SSH URL",
    input: "ssh://user:pass@git-host/org/repo",
    expected: "ssh://<redacted>@git-host/org/repo",
  },
  {
    label: "IPv6 literal with port",
    input: "ssh://user:pass@[::1]:2222/org/repo.git",
    expected: "ssh://<redacted>@[::1]:2222/org/repo.git",
  },
  {
    label: "URL with query, fragment, percent encoding, and @ in password",
    input: "https://alice:p@ss%21@localhost:3000/org/repo.git?ref=main&x=1#top",
    expected: "https://<redacted>@localhost:3000/org/repo.git?ref=main&x=1#top",
  },
  {
    label: "URL with empty host after @",
    input: "https://alice:tok_secret_987@",
    expected: "https://<redacted>@",
  },
  {
    label: "SCP remote with user",
    input: "git@github.com:org/repo.git",
    expected: "<redacted>@github.com:org/repo.git",
  },
  {
    label: "SCP remote with user, password, and short host",
    input: "alice:p@ss@git-host:org/repo",
    expected: "<redacted>@git-host:org/repo",
  },
  {
    label: "multiple URLs in one message",
    input: "from https://u1:s1@host1/a to https://u2:s2@host2/b",
    expected: "from https://<redacted>@host1/a to https://<redacted>@host2/b",
  },
  {
    label: "leaves credential-free URLs untouched",
    input: "https://github.com/org/repo.git http://localhost:3000/a/b.git https://github.com/org/repo/blob/main/@types/node",
    expected: "https://github.com/org/repo.git http://localhost:3000/a/b.git https://github.com/org/repo/blob/main/@types/node",
  },
  {
    label: "leaves query @ outside authority untouched",
    input: "https://github.com/org/repo?email=foo@bar.com",
    expected: "https://github.com/org/repo?email=foo@bar.com",
  },
  {
    label: "leaves prose email followed by colon and space untouched",
    input: "contact alice@example.com: please help",
    expected: "contact alice@example.com: please help",
  },
])("redactRemoteUrlCredentials: $label", ({ input, expected }) => {
  expect(redactRemoteUrlCredentials(input)).toBe(expected);
});

it("sanitizeConfigErrorText, sanitizeConfigKeySegment, and formatSafeConfigPath combine URL and email redaction", () => {
  expect(
    sanitizeConfigErrorText(
      'bad "https://alice:tok_secret_987@localhost:3000/a/b.git" and mail alice@example.com',
    ),
  ).toBe(
    'bad "https://<redacted>@localhost:3000/a/b.git" and mail <redacted-key>',
  );
  expect(
    sanitizeConfigErrorText("contact alice@example.com: please help"),
  ).toBe("contact <redacted-key>: please help");
  expect(
    sanitizeConfigErrorText('bad "https://alice:abc/def@localhost:3000/a/b.git"'),
  ).toBe('bad "<redacted>"');
  expect(
    sanitizeConfigErrorText('bad "alice:tok@localhost/org/repo"'),
  ).toBe('bad "<redacted>"');
  expect(
    sanitizeConfigErrorText('bad "https://alice:abc/def@github.com/a/b.git"'),
  ).toBe('bad "<redacted>"');
  expect(
    sanitizeConfigErrorText('bad "alice:tok@github.com/org/repo"'),
  ).toBe('bad "<redacted>"');
  expect(
    redactRemoteUrlCredentials("https://example.com/@org/repo"),
  ).toBe("https://example.com/@org/repo");
  expect(
    sanitizeConfigErrorText("see https://example.com/@org/repo and @types/node"),
  ).toBe("see <redacted> and @types/node");
  expect(
    sanitizeConfigKeySegment("https://alice:tok_secret_987@localhost:3000/a/b.git"),
  ).toBe("<redacted-key>");
  expect(sanitizeConfigKeySegment("user@internal:org/repo")).toBe("<redacted-key>");
  expect(sanitizeConfigKeySegment("alice@example.com")).toBe("<redacted-key>");
  expect(
    sanitizeConfigKeySegment("https://alice:abc/def@localhost:3000/a/b.git"),
  ).toBe("<redacted-key>");
  expect(sanitizeConfigKeySegment("alice:tok@localhost/org/repo")).toBe(
    "<redacted-key>",
  );
  expect(sanitizeConfigKeySegment("https://github.com/org/repo.git")).toBe(
    "https://github.com/org/repo.git",
  );
  expect(
    formatSafeConfigPath([
      "projects",
      "remote_aliases",
      "https://alice:tok_secret_987@localhost:3000/a/b.git",
    ]),
  ).toBe("projects.remote_aliases.<redacted-key>");
});

it.each([
  ['bad "https://alice:123/def@localhost:3000/a/b.git"', 'bad "<redacted>"'],
  ['bad "https://alice:/def@localhost/a/b.git"', 'bad "<redacted>"'],
  ['bad "https://alice:123?def@localhost/a/b.git"', 'bad "<redacted>"'],
  ['bad "https://alice:123/def@github.com/a/b.git"', 'bad "<redacted>"'],
  ['bad "@alice:tok@localhost/org/repo"', 'bad "<redacted>"'],
  ['bad "https://<redacted>@host/foo@bar"', 'bad "<redacted>"'],
  ['bad "<redacted>@host/foo@bar"', 'bad "<redacted>"'],
  ['bad "https://<redacted>@localhost:3000/a/b.git"', 'bad "https://<redacted>@localhost:3000/a/b.git"'],
  ['bad "<redacted>@github.com:org/repo.git"', 'bad "<redacted>@github.com:org/repo.git"'],
])("sanitizeConfigErrorText handles ambiguous and repeated @ tokens: %s", (input, expected) => {
  expect(sanitizeConfigErrorText(input)).toBe(expected);
});

it.each([
  {
    label: "HTTPS password containing unescaped slash",
    badUrl: "https://alice:abc/def@localhost:3000/a/b.git",
    secrets: ["alice", "abc/def"],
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
