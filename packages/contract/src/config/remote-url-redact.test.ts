import { expect, it } from "vitest";
import {
  formatSafeConfigPath,
  redactRemoteUrlCredentials,
  sanitizeConfigErrorText,
  sanitizeConfigKeySegment,
} from "../index.ts";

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
    label: "URL password with trailing comma (RFC 3986 sub-delim)",
    input: "https://alice:abc,@localhost/x",
    expected: "https://<redacted>@localhost/x",
  },
  {
    label: "URL password with parentheses (RFC 3986 sub-delims)",
    input: "https://alice:p(ss)@localhost/x",
    expected: "https://<redacted>@localhost/x",
  },
  {
    label: "URL password with embedded comma (RFC 3986 sub-delim)",
    input: "https://alice:ab,cd@localhost/x",
    expected: "https://<redacted>@localhost/x",
  },
  {
    label: "URL password with apostrophe (RFC 3986 sub-delim)",
    input: "https://alice:p'ss@localhost/x",
    expected: "https://<redacted>@localhost/x",
  },
  {
    label: "URL password with equals sign (RFC 3986 sub-delim)",
    input: "https://alice:p=ss@localhost/x",
    expected: "https://<redacted>@localhost/x",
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
  {
    label: "leaves path @org untouched",
    input: "https://example.com/@org/repo",
    expected: "https://example.com/@org/repo",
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
    sanitizeConfigErrorText('bad "https://alice:abc/xyz@localhost:3000/a/b.git"'),
  ).toBe('bad "<redacted>"');
  expect(
    sanitizeConfigErrorText('bad "alice:tok@localhost/org/repo"'),
  ).toBe('bad "<redacted>"');
  expect(
    sanitizeConfigErrorText('bad "https://alice:abc/xyz@github.com/a/b.git"'),
  ).toBe('bad "<redacted>"');
  expect(
    sanitizeConfigErrorText('bad "alice:tok@github.com/org/repo"'),
  ).toBe('bad "<redacted>"');
  expect(
    sanitizeConfigErrorText("see https://example.com/@org/repo and @types/node"),
  ).toBe("see <redacted> and @types/node");
  expect(
    sanitizeConfigKeySegment("https://alice:tok_secret_987@localhost:3000/a/b.git"),
  ).toBe("<redacted-key>");
  expect(sanitizeConfigKeySegment("user@internal:org/repo")).toBe("<redacted-key>");
  expect(sanitizeConfigKeySegment("alice@example.com")).toBe("<redacted-key>");
  expect(
    sanitizeConfigKeySegment("https://alice:abc/xyz@localhost:3000/a/b.git"),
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
  ['bad "https://alice:123/xyz@localhost:3000/a/b.git"', 'bad "<redacted>"'],
  ['bad "https://alice:/xyz@localhost/a/b.git"', 'bad "<redacted>"'],
  ['bad "https://alice:123?xyz@localhost/a/b.git"', 'bad "<redacted>"'],
  ['bad "https://alice:123/xyz@github.com/a/b.git"', 'bad "<redacted>"'],
  ['bad "@alice:tok@localhost/org/repo"', 'bad "<redacted>"'],
  ['bad "https://<redacted>@host/foo@bar"', 'bad "<redacted>"'],
  ['bad "<redacted>@host/foo@bar"', 'bad "<redacted>"'],
  ['bad "https://<redacted>@localhost:3000/a/b.git"', 'bad "https://<redacted>@localhost:3000/a/b.git"'],
  ['bad "<redacted>@github.com:org/repo.git"', 'bad "<redacted>@github.com:org/repo.git"'],
  ["https://alice:abc/def+gh==@localhost/x", "<redacted>"],
  ["https://alice:abc/xyz+gh==@localhost/x", "<redacted>"],
  ["https://alice:123/xyz+gh==@localhost/x", "<redacted>"],
  ["https://alice:abc,@localhost/x", "https://<redacted>@localhost/x"],
  ["https://alice:p(ss)@localhost/x", "https://<redacted>@localhost/x"],
  ["https://alice:ab,cd@localhost/x", "https://<redacted>@localhost/x"],
  ["https://alice:p'ss@localhost/x", "https://<redacted>@localhost/x"],
  ["key=https://alice:abc/xyz@localhost/x", "<redacted>"],
  ["key=https://alice:abc@localhost/x", "<redacted>"],
  ["foo=alice@example.com", "<redacted>"],
  ["'https://alice:abc/xyz==@localhost/x',", "'<redacted>',"],
  ["foo(@bar)", "<redacted>"],
  ["@types/node", "@types/node"],
  ["'@types/node'", "'@types/node'"],
  ["https://<redacted>@github.com/a/b", "https://<redacted>@github.com/a/b"],
  ["https://<redacted>@", "<redacted>"],
  ["plain error message without at sign", "plain error message without at sign"],
])("sanitizeConfigErrorText handles ambiguous, sub-delim, and repeated @ tokens: %s", (input, expected) => {
  expect(sanitizeConfigErrorText(input)).toBe(expected);
});
