import { expect, it } from "vitest";
import { z } from "zod";
import {
  checkStopgaps,
  fetchGitHubIssueStatus,
  formatViolationReport,
  GitTrackedFilesSchema,
  parseGitHubRepoSlug,
  type FetchLike,
  type RepoSlug,
  type StopgapCheckSource,
} from "../check-stopgap.ts";

const TEST_REPO: RepoSlug = { owner: "ng-technology-llc", repo: "orca-board" };
const TEST_TOKEN = "test-token-value";

function sg(suffix = ""): string {
  return ["STOP", "GAP", suffix].join("");
}

function sgMixed(prefix: "stop" | "Stop", suffix: string): string {
  return [prefix, "gap", suffix].join("");
}

function createMemorySource(options: {
  readonly files: Readonly<Record<string, string | null>>;
  readonly fetchImpl?: FetchLike;
  readonly credentialsError?: Error;
}): {
  readonly source: StopgapCheckSource;
  readonly queriedIssues: number[];
  readonly getCredentialsCallCount: () => number;
} {
  const queriedIssues: number[] = [];
  let credentialsCalls = 0;
  const fetchImpl: FetchLike =
    options.fetchImpl ?? (() => Promise.reject(new Error("测试未配置模拟 fetch")));

  const source: StopgapCheckSource = {
    listTrackedFiles: () => Promise.resolve(Object.keys(options.files)),
    readTrackedFileText: (file) => Promise.resolve(options.files[file] ?? null),
    resolveCredentialsAndRepo: () => {
      credentialsCalls += 1;
      if (options.credentialsError !== undefined) {
        return Promise.reject(options.credentialsError);
      }
      return Promise.resolve({ repo: TEST_REPO, token: TEST_TOKEN });
    },
    lookupIssue: ({ repo, token, issueNumber }) => {
      queriedIssues.push(issueNumber);
      return fetchGitHubIssueStatus({ repo, token, issueNumber, fetchImpl });
    },
  };
  return { source, queriedIssues, getCredentialsCallCount: () => credentialsCalls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

it("正常通过：记号格式合法且指向未关闭工单，同行多记号与重复记号去重查询", async () => {
  const requestedUrls: string[] = [];
  const { source, queriedIssues } = createMemorySource({
    files: {
      "src/temp-guard.ts": [
        `// ${sg("(#2)")} 等长期方案就位后拆除`,
        `const x = 1; // ${sg("(#2)")} 同工单另一处；以及 ${sg("(#5)")}`,
      ].join("\n"),
      "docs/adr/0004-example.md": [
        "讲解记号写法：`STOPGAP` 与 `STOPGAP(#工单号)` 不算真记号。",
        "路径 0004-no-stopgaps-rules.md、tools/check-stopgap.ts、checkStopgap 不误报。",
      ].join("\n"),
      "assets/logo.png": null,
    },
    fetchImpl: (url) => {
      requestedUrls.push(url);
      if (url.endsWith("/issues/2")) {
        return Promise.resolve(jsonResponse({ number: 2, state: "open", title: "过渡做法记号检查" }));
      }
      if (url.endsWith("/issues/5")) {
        return Promise.resolve(jsonResponse({ number: 5, state: "open", title: "后续拆除任务" }));
      }
      return Promise.resolve(jsonResponse({ message: "Not Found" }, 404));
    },
  });

  const result = await checkStopgaps(source);
  expect(result.ok).toBe(true);
  expect(result.checkedFiles).toBe(3);
  expect(result.markerCount).toBe(3);
  expect(result.violations).toEqual([]);
  expect(queriedIssues).toEqual([2, 5]);
  expect(requestedUrls).toHaveLength(2);
});

it("仓库无真记号且仅有文档讲解写法时，不请求凭证也不连接口", async () => {
  const { source, queriedIssues, getCredentialsCallCount } = createMemorySource({
    files: {
      "docs/adr/0004.md": "必须在旁边写记号 `STOPGAP(#工单号)`，裸写 `STOPGAP` 会被拦下。",
    },
  });
  const result = await checkStopgaps(source);
  expect(result.ok).toBe(true);
  expect(result.markerCount).toBe(0);
  expect(getCredentialsCallCount()).toBe(0);
  expect(queriedIssues).toEqual([]);
});

it("没写工单号或记号格式、大小写不合法时失败并指出文件与行号", async () => {
  const lines = [
    `// ${sg()}`,
    `// ${sg(": 先凑合")}`,
    `// ${sg("()")}`,
    `// ${sg("(#)")}`,
    `// ${sg("(12)")}`,
    `// ${sg(" (#12)")}`,
    `// ${sg("(#0)")}`,
    `// ${sg("(#02)")}`,
    `// ${sgMixed("stop", "(#2)")}`,
    `// ${sgMixed("Stop", " #2")}`,
    "`foo`" + sg() + "`bar`",
    "`// " + sg() + "`",
    "说明 `STOPGAP` 但同行漏写了 " + sg(),
  ];
  const { source } = createMemorySource({ files: { "src/bad-markers.ts": lines.join("\n") } });
  const result = await checkStopgaps(source);
  expect(result.ok).toBe(false);
  const expectedLines = lines.map((lineText, idx) => ({
    file: "src/bad-markers.ts",
    line: lineText.length > 0 ? idx + 1 : 0,
  }));
  expect(result.violations.map((v) => ({ file: v.file, line: v.line }))).toEqual(expectedLines);
  const report = formatViolationReport(result.violations);
  expect(report).toContain("src/bad-markers.ts:1:4:");
  expect(report).toContain("src/bad-markers.ts:9:4:");
});

it("工单不存在（404/410）或编号指向 PR 时失败并指出文件与行号", async () => {
  const { source } = createMemorySource({
    files: {
      "src/missing.ts": ["const ok = true;", `// ${sg("(#999)")}`, `// ${sg("(#10)")}`, `// ${sg("(#888)")}`].join("\n"),
    },
    fetchImpl: (url) => {
      if (url.endsWith("/issues/999")) return Promise.resolve(jsonResponse({ message: "Not Found" }, 404));
      if (url.endsWith("/issues/888")) return Promise.resolve(jsonResponse({ message: "Gone" }, 410));
      if (url.endsWith("/issues/10")) {
        return Promise.resolve(
          jsonResponse({
            number: 10,
            state: "open",
            title: "某个 PR",
            pull_request: { url: "https://api.github.com/repos/x/y/pulls/10" },
          }),
        );
      }
      return Promise.resolve(jsonResponse({ message: "Unexpected" }, 500));
    },
  });

  const result = await checkStopgaps(source);
  expect(result.ok).toBe(false);
  expect(result.violations).toHaveLength(3);
  expect(result.violations[0]).toMatchObject({ file: "src/missing.ts", line: 2 });
  expect(result.violations[0]?.message).toContain("不存在");
  expect(result.violations[1]).toMatchObject({ file: "src/missing.ts", line: 3 });
  expect(result.violations[1]?.message).toContain("Pull Request");
  expect(result.violations[2]).toMatchObject({ file: "src/missing.ts", line: 4 });
  expect(result.violations[2]?.message).toContain("不存在");
});

it("工单已关时失败并指出文件与行号（包括反引号内写了具体数字的情况）", async () => {
  const { source } = createMemorySource({
    files: {
      "tools/legacy.ts": `const a = 1;\n// ${sg("(#1)")}\n`,
      "docs/note.md": `临时手工步骤（\`${sg("(#1)")}\`）\n`,
    },
    fetchImpl: () =>
      Promise.resolve(jsonResponse({ number: 1, state: "closed", title: "TypeScript 项目骨架" })),
  });
  const result = await checkStopgaps(source);
  expect(result.ok).toBe(false);
  expect(result.violations).toHaveLength(2);
  expect(result.violations[0]).toMatchObject({ file: "tools/legacy.ts", line: 2 });
  expect(result.violations[0]?.message).toContain("已关闭");
  expect(result.violations[1]).toMatchObject({ file: "docs/note.md", line: 1 });
  expect(result.violations[1]?.message).toContain("已关闭");
});

it("接口出错（断网、HTTP 401、响应结构异常、缺凭证）时必须失败并说明原因", async () => {
  const net = await checkStopgaps(
    createMemorySource({
      files: { "src/net.ts": `// ${sg("(#2)")}` },
      fetchImpl: () => Promise.reject(new TypeError("fetch failed")),
    }).source,
  );
  expect(net.ok).toBe(false);
  expect(net.violations[0]).toMatchObject({ file: "src/net.ts", line: 1 });
  expect(net.violations[0]?.message).toContain("fetch failed");

  const http = await checkStopgaps(
    createMemorySource({
      files: { "src/http.ts": `// ${sg("(#2)")}` },
      fetchImpl: () => Promise.resolve(jsonResponse({ message: "Bad credentials" }, 401)),
    }).source,
  );
  expect(http.ok).toBe(false);
  expect(http.violations[0]?.message).toContain("HTTP 401");
  expect(http.violations[0]?.message).toContain("Bad credentials");

  const schema = await checkStopgaps(
    createMemorySource({
      files: { "src/schema.ts": `// ${sg("(#2)")}` },
      fetchImpl: () => Promise.resolve(jsonResponse({ number: 2, state: "archived", title: "坏数据" })),
    }).source,
  );
  expect(schema.ok).toBe(false);
  expect(schema.violations[0]?.message).toContain("校验失败");

  const auth = await checkStopgaps(
    createMemorySource({
      files: { "src/auth.ts": `// ${sg("(#2)")}` },
      credentialsError: new Error("gh 未登录"),
    }).source,
  );
  expect(auth.ok).toBe(false);
  expect(auth.violations[0]?.message).toContain("gh 未登录");
});

it("parseGitHubRepoSlug 支持 GITHUB_REPOSITORY、HTTPS 与 SSH 远端地址", () => {
  expect(parseGitHubRepoSlug("ng-technology-llc/orca-board")).toEqual(TEST_REPO);
  expect(parseGitHubRepoSlug("https://github.com/ng-technology-llc/orca-board.git\n")).toEqual(TEST_REPO);
  expect(parseGitHubRepoSlug("git@github.com:ng-technology-llc/orca-board.git")).toEqual(TEST_REPO);
  expect(parseGitHubRepoSlug("ssh://git@github.com/ng-technology-llc/orca-board")).toEqual(TEST_REPO);
  expect(() => parseGitHubRepoSlug("https://example.com/a/b")).toThrow();
});

it("GitTrackedFilesSchema 拒绝空路径、绝对路径与 .. 越界路径", () => {
  expect(GitTrackedFilesSchema.parse(["src/a.ts", "tools/b.ts"])).toEqual(["src/a.ts", "tools/b.ts"]);
  expect(() => GitTrackedFilesSchema.parse([""])).toThrow(z.ZodError);
  expect(() => GitTrackedFilesSchema.parse(["/etc/passwd"])).toThrow(z.ZodError);
  expect(() => GitTrackedFilesSchema.parse(["../outside.ts"])).toThrow(z.ZodError);
});
