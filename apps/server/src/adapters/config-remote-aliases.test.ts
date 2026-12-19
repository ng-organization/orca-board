import { expect, it } from "vitest";
import { mergeFileConfigWithAliases } from "./config-remote-aliases.ts";
import { ConfigValidationError, loadServerConfig } from "./config.ts";

it("redacts credential-bearing URLs in cross-layer remote_aliases errors", () => {
  const userToml = [
    "[projects.remote_aliases]",
    '"https://alice:tok_secret_987@github.com/ng-organization/orca-board.git" = "https://github.com/ng-technology-llc/orca-board.git"',
  ].join("\n");
  let caught: unknown;
  try {
    loadServerConfig({
      env: { ORCA_HOME: "/tmp/orca-alias-redact" },
      readFileText: () => userToml,
    });
  } catch (err: unknown) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ConfigValidationError);
  const err = caught instanceof ConfigValidationError ? caught : null;
  expect(err?.message).not.toContain("tok_secret_987");
  expect(err?.message).not.toContain("alice:tok_secret_987@");
  expect(err?.issues[0]?.path).toBe("projects.remote_aliases.<redacted-key>");
});

it("redacts credential-bearing dotless host URLs in single-layer and cross-layer errors", () => {
  const userToml = [
    "[projects.remote_aliases]",
    '"https://alice:tok_secret_987@localhost:3000/a/b.git" = "https://localhost:3000/a/b"',
  ].join("\n");
  let caught: unknown;
  try {
    loadServerConfig({
      env: { ORCA_HOME: "/tmp/orca-alias-single-redact" },
      readFileText: () => userToml,
    });
  } catch (err: unknown) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ConfigValidationError);
  const singleErr = caught instanceof ConfigValidationError ? caught : null;
  expect(singleErr?.issues[0]?.path).toBe("projects.remote_aliases.<redacted-key>");
  expect(singleErr?.issues[0]?.message).not.toContain("tok_secret_987");
  expect(singleErr?.issues[0]?.message).not.toContain("alice");
  expect(singleErr?.message).not.toContain("tok_secret_987");
  expect(singleErr?.message).not.toContain("alice");

  const crossLayer = mergeFileConfigWithAliases({
    defaultsObj: {
      projects: {
        remote_aliases: { "https://localhost:3000/a/b": "https://localhost:3000/c/d" },
      },
    },
    defaultsText: '[projects.remote_aliases]\n"https://localhost:3000/a/b" = "https://localhost:3000/c/d"\n',
    overrideObj: {
      projects: {
        remote_aliases: {
          "https://alice:tok_secret_987@localhost:3000/c/d.git": "https://localhost:3000/a/b",
        },
      },
    },
    overrideFile: "config.toml",
    overrideText:
      '[projects.remote_aliases]\n"https://alice:tok_secret_987@localhost:3000/c/d.git" = "https://localhost:3000/a/b"\n',
  });
  expect(crossLayer.ok).toBe(false);
  if (crossLayer.ok) return;
  const issue = crossLayer.issues[0];
  expect(issue?.path).toBe("projects.remote_aliases.<redacted-key>");
  expect(issue?.message).not.toContain("tok_secret_987");
  expect(issue?.message).not.toContain("alice");
  expect(JSON.stringify(crossLayer.issues)).not.toContain("tok_secret_987");
  expect(JSON.stringify(crossLayer.issues)).not.toContain("alice");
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
])("redacts malformed credential-bearing URLs in server single-layer and cross-layer errors ($label)", ({
  badUrl,
  secrets,
}) => {
  const userToml = [
    "[projects.remote_aliases]",
    `"${badUrl}" = "https://localhost:3000/a/b"`,
  ].join("\n");
  let caught: unknown;
  try {
    loadServerConfig({
      env: { ORCA_HOME: "/tmp/orca-alias-malformed-redact" },
      readFileText: () => userToml,
    });
  } catch (err: unknown) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ConfigValidationError);
  const singleErr = caught instanceof ConfigValidationError ? caught : null;
  expect(singleErr?.issues[0]?.path).toBe("projects.remote_aliases.<redacted-key>");
  for (const secret of secrets) {
    expect(singleErr?.issues[0]?.path).not.toContain(secret);
    expect(singleErr?.issues[0]?.message).not.toContain(secret);
    expect(singleErr?.message).not.toContain(secret);
  }

  const crossLayer = mergeFileConfigWithAliases({
    defaultsObj: {
      projects: {
        remote_aliases: { "https://localhost:3000/a/b": "https://localhost:3000/c/d" },
      },
    },
    defaultsText: '[projects.remote_aliases]\n"https://localhost:3000/a/b" = "https://localhost:3000/c/d"\n',
    overrideObj: {
      projects: {
        remote_aliases: { [badUrl]: "https://localhost:3000/a/b" },
      },
    },
    overrideFile: "config.toml",
    overrideText: userToml,
  });
  expect(crossLayer.ok).toBe(false);
  if (crossLayer.ok) return;
  const issue = crossLayer.issues[0];
  expect(issue?.path).toBe("projects.remote_aliases.<redacted-key>");
  for (const secret of secrets) {
    expect(issue?.path).not.toContain(secret);
    expect(issue?.message).not.toContain(secret);
  }
});

it("preserves sibling keys under projects when merging file config with remote_aliases", () => {
  const from = "https://github.com/org-a/repo";
  const to = "https://github.com/org-b/repo";
  const outcome = mergeFileConfigWithAliases({
    defaultsObj: {
      projects: {
        other_setting: "keep-me",
        remote_aliases: { [from]: to },
      },
    },
    defaultsText: `[projects.remote_aliases]\n"${from}" = "${to}"\n`,
    overrideObj: {},
    overrideFile: "config.toml",
    overrideText: null,
  });
  expect(outcome.ok).toBe(true);
  if (!outcome.ok) return;
  expect(outcome.mergedWithFile["projects"]).toEqual({
    other_setting: "keep-me",
    remote_aliases: { [from]: to },
  });
});

it.each([
  {
    label: "HTTPS password containing unescaped slash",
    badUrl: "https://alice:abc/xyz@localhost:3000/a/b.git",
    secrets: ["alice", "abc/xyz"],
  },
  {
    label: "HTTPS password with unescaped slash, plus, and equals",
    badUrl: "https://alice:abc/xyz+gh==@localhost/x",
    secrets: ["alice", "abc", "xyz", "gh"],
  },
  {
    label: "HTTPS password with trailing comma",
    badUrl: "https://alice:abc,@localhost/x",
    secrets: ["alice", "abc"],
  },
  {
    label: "HTTPS password with parentheses",
    badUrl: "https://alice:p(ss)@localhost/x",
    secrets: ["alice", "p(ss)"],
  },
  {
    label: "HTTPS password with embedded comma",
    badUrl: "https://alice:ab,cd@localhost/x",
    secrets: ["alice", "ab,cd"],
  },
  {
    label: "HTTPS password with apostrophe",
    badUrl: "https://alice:p'ss@localhost/x",
    secrets: ["alice", "p'ss"],
  },
  {
    label: "key= prefix before malformed credential URL",
    badUrl: "key=https://alice:abc/xyz@localhost/x",
    secrets: ["alice", "abc", "xyz"],
  },
  {
    label: "HTTPS numeric password before unescaped slash on dotless host",
    badUrl: "https://alice:123/xyz@localhost:3000/a/b.git",
    secrets: ["alice", "123", "xyz"],
  },
  {
    label: "HTTPS empty password before unescaped slash",
    badUrl: "https://alice:/xyz@localhost/a/b.git",
    secrets: ["alice", "xyz"],
  },
  {
    label: "HTTPS numeric password before query delimiter",
    badUrl: "https://alice:123?xyz@localhost/a/b.git",
    secrets: ["alice", "123", "xyz"],
  },
  {
    label: "HTTPS numeric password before unescaped slash on github.com",
    badUrl: "https://alice:123/xyz@github.com/a/b.git",
    secrets: ["alice", "123", "xyz"],
  },
  {
    label: "leading @ followed by second @ with userinfo",
    badUrl: "@alice:tok@localhost/org/repo",
    secrets: ["alice", "tok"],
  },
  {
    label: "missing scheme with userinfo",
    badUrl: "alice:tok@localhost/org/repo",
    secrets: ["alice", "tok"],
  },
])("redacts malformed credential-bearing URLs in TOML syntax and unknown key errors ($label)", ({
  badUrl,
  secrets,
}) => {
  const cases = [
    {
      name: "TOML syntax error with unclosed quote",
      toml: `[projects.remote_aliases]\n"${badUrl} = "https://localhost:3000/a/b"\n`,
    },
    {
      name: "unknown key under [projects]",
      toml: `[projects]\n"${badUrl}" = "x"\n`,
    },
    {
      name: "unknown top-level key",
      toml: `"${badUrl}" = "x"\n`,
    },
  ];
  for (const testCase of cases) {
    let caught: unknown;
    try {
      loadServerConfig({
        env: { ORCA_HOME: "/tmp/orca-alias-syntax-unknown-redact" },
        readFileText: () => testCase.toml,
      });
    } catch (err: unknown) {
      caught = err;
    }
    expect(caught, testCase.name).toBeInstanceOf(ConfigValidationError);
    const err = caught instanceof ConfigValidationError ? caught : null;
    expect(err?.issues.length, testCase.name).toBeGreaterThan(0);
    for (const secret of secrets) {
      expect(err?.message ?? "", testCase.name).not.toContain(secret);
      for (const issue of err?.issues ?? []) {
        expect(issue.path, testCase.name).not.toContain(secret);
        expect(issue.message, testCase.name).not.toContain(secret);
        expect(issue.hint, testCase.name).not.toContain(secret);
      }
    }
  }
});
