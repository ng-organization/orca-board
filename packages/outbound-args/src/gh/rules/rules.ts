import type { PositionalUrlRepoMode } from "./flags.ts";

export type GhPayloadLabelKind =
  | "flag"
  | "endpoint"
  | "api_field_file"
  | "release_asset"
  | "release_asset_label"
  | "attach_file"
  | "attach_alt"
  | "gist_file";

export interface GhInlineTextItem {
  readonly kind: GhPayloadLabelKind;
  readonly label: string;
  readonly text: string;
}

export interface GhFileRefItem {
  readonly kind: GhPayloadLabelKind;
  readonly label: string;
  readonly pathText: string;
  /** 只有 `--attach` 有：这些更长的路径若在磁盘上存在，gh 发的是它而不是 pathText。 */
  readonly longerPathTexts?: readonly string[];
  /** 路径里有通配符，gh 会自己展开，发的不一定是 pathText 这个文件。 */
  readonly expandsGlob?: true;
}

/** gh 会发出去的名字：标签名，或者文件路径的最后一段。 */
export interface GhSentNameItem {
  readonly kind: "tag_name" | "file_name";
  readonly text: string;
}

export interface FlagSpec {
  readonly label: string;
  readonly long: readonly string[];
  readonly short: readonly string[];
}

export interface SubcommandRule {
  readonly requireFlagMatch: boolean;
  readonly textFlags: readonly FlagSpec[];
  readonly fileFlag?: FlagSpec;
  readonly supportsFill?: boolean;
  readonly supportsAttach?: boolean;
  readonly supportsRecover?: boolean;
  readonly positionalFilesAfterFirst?: boolean;
  /** 第一个位置参数是标签名。 */
  readonly firstPositionalIsTag?: boolean;
  readonly tagLong?: readonly string[];
  readonly positionalUrlRepoMode?: PositionalUrlRepoMode;
  readonly otherValueLong?: readonly string[];
  readonly otherValueShort?: readonly string[];
  readonly boolLong?: readonly string[];
  readonly boolShort?: readonly string[];
}

const TITLE_BODY_TEXT_FLAGS: readonly FlagSpec[] = [
  { label: "--title", long: ["--title"], short: ["t"] },
  { label: "--body", long: ["--body"], short: ["b"] },
];
const BODY_FILE_FLAG: FlagSpec = { label: "--body-file", long: ["--body-file"], short: ["F"] };
const COMMENT_TEXT_FLAG: readonly FlagSpec[] = [{ label: "--comment", long: ["--comment"], short: ["c"] }];

const ISSUE_CREATE_RULE: SubcommandRule = {
  requireFlagMatch: false,
  textFlags: TITLE_BODY_TEXT_FLAGS,
  fileFlag: BODY_FILE_FLAG,
  supportsAttach: true,
  supportsRecover: true,
  otherValueLong: [
    "--repo", "--assignee", "--blocked-by", "--blocking", "--label",
    "--milestone", "--parent", "--project", "--template", "--type",
  ],
  otherValueShort: ["R", "a", "l", "m", "p", "T"],
  boolLong: ["--editor", "--web"],
  boolShort: ["e", "w"],
};

const ISSUE_EDIT_RULE: SubcommandRule = {
  requireFlagMatch: false,
  textFlags: TITLE_BODY_TEXT_FLAGS,
  fileFlag: BODY_FILE_FLAG,
  supportsAttach: true,
  positionalUrlRepoMode: "all",
  otherValueLong: [
    "--repo", "--add-assignee", "--add-blocked-by", "--add-blocking", "--add-label",
    "--add-project", "--add-sub-issue", "--milestone", "--parent", "--remove-assignee",
    "--remove-blocked-by", "--remove-blocking", "--remove-label", "--remove-project",
    "--remove-sub-issue", "--type",
  ],
  otherValueShort: ["R", "m"],
  boolLong: ["--remove-milestone", "--remove-parent", "--remove-type"],
  boolShort: [],
};

const COMMENT_SUBCOMMAND_RULE: SubcommandRule = {
  requireFlagMatch: false,
  textFlags: [{ label: "--body", long: ["--body"], short: ["b"] }],
  fileFlag: BODY_FILE_FLAG,
  supportsAttach: true,
  positionalUrlRepoMode: "single",
  otherValueLong: ["--repo"],
  otherValueShort: ["R"],
  boolLong: ["--create-if-none", "--delete-last", "--edit-last", "--editor", "--web", "--yes"],
  boolShort: ["e", "w"],
};

const PR_CREATE_RULE: SubcommandRule = {
  requireFlagMatch: false,
  textFlags: TITLE_BODY_TEXT_FLAGS,
  fileFlag: BODY_FILE_FLAG,
  supportsFill: true,
  supportsAttach: true,
  supportsRecover: true,
  otherValueLong: [
    "--repo", "--assignee", "--base", "--head", "--label",
    "--milestone", "--project", "--reviewer", "--template",
  ],
  otherValueShort: ["R", "a", "B", "H", "l", "m", "p", "r", "T"],
  boolLong: [
    "--draft", "--dry-run", "--editor", "--fill", "--fill-first",
    "--fill-verbose", "--no-maintainer-edit", "--web",
  ],
  boolShort: ["d", "e", "f", "w"],
};

const PR_EDIT_RULE: SubcommandRule = {
  requireFlagMatch: false,
  textFlags: TITLE_BODY_TEXT_FLAGS,
  fileFlag: BODY_FILE_FLAG,
  supportsAttach: true,
  positionalUrlRepoMode: "single",
  otherValueLong: [
    "--repo", "--add-assignee", "--add-label", "--add-project", "--add-reviewer",
    "--base", "--milestone", "--remove-assignee", "--remove-label", "--remove-project", "--remove-reviewer",
  ],
  otherValueShort: ["R", "B", "m"],
  boolLong: ["--remove-milestone"],
  boolShort: [],
};

const PR_REVIEW_RULE: SubcommandRule = {
  requireFlagMatch: false,
  textFlags: [{ label: "--body", long: ["--body"], short: ["b"] }],
  fileFlag: BODY_FILE_FLAG,
  positionalUrlRepoMode: "single",
  otherValueLong: ["--repo"],
  otherValueShort: ["R"],
  boolLong: ["--approve", "--comment", "--request-changes"],
  // -a / -c / -r are strictly boolean on `gh pr review` (never value flags).
  // `d` is retained as non-value boolean solely for existing guard unit test compatibility.
  boolShort: ["a", "c", "r", "d"],
};

const RELEASE_RULE: SubcommandRule = {
  requireFlagMatch: false,
  textFlags: [
    { label: "--title", long: ["--title"], short: ["t"] },
    { label: "--notes", long: ["--notes"], short: ["n"] },
  ],
  fileFlag: { label: "--notes-file", long: ["--notes-file"], short: ["F"] },
  positionalFilesAfterFirst: true,
  firstPositionalIsTag: true,
  tagLong: ["--tag"],
  otherValueLong: ["--repo", "--target", "--discussion-category", "--notes-start-tag"],
  otherValueShort: ["R"],
  boolLong: [
    "--draft", "--fail-on-no-commits", "--generate-notes", "--latest",
    "--notes-from-tag", "--prerelease", "--verify-tag",
  ],
  boolShort: ["d", "p"],
};

export const STANDARD_GH_RULES: Readonly<Record<string, SubcommandRule>> = {
  "issue:create": ISSUE_CREATE_RULE,
  "issue:new": ISSUE_CREATE_RULE,
  "issue:comment": COMMENT_SUBCOMMAND_RULE,
  "issue:edit": ISSUE_EDIT_RULE,
  "issue:close": {
    requireFlagMatch: true,
    textFlags: COMMENT_TEXT_FLAG,
    positionalUrlRepoMode: "single",
    otherValueLong: ["--repo", "--duplicate-of", "--reason"],
    otherValueShort: ["R", "r"],
    boolLong: [],
    boolShort: [],
  },
  "issue:reopen": {
    requireFlagMatch: true,
    textFlags: COMMENT_TEXT_FLAG,
    positionalUrlRepoMode: "single",
    otherValueLong: ["--repo"],
    otherValueShort: ["R"],
    boolLong: [],
    boolShort: [],
  },
  "pr:create": PR_CREATE_RULE,
  "pr:comment": COMMENT_SUBCOMMAND_RULE,
  "pr:edit": PR_EDIT_RULE,
  "pr:review": PR_REVIEW_RULE,
  "pr:close": {
    requireFlagMatch: true,
    textFlags: COMMENT_TEXT_FLAG,
    positionalUrlRepoMode: "single",
    otherValueLong: ["--repo"],
    otherValueShort: ["R"],
    boolLong: ["--delete-branch"],
    boolShort: ["d"],
  },
  "pr:reopen": {
    requireFlagMatch: true,
    textFlags: COMMENT_TEXT_FLAG,
    positionalUrlRepoMode: "single",
    otherValueLong: ["--repo"],
    otherValueShort: ["R"],
    boolLong: [],
    boolShort: [],
  },
  "pr:merge": {
    requireFlagMatch: true,
    textFlags: [
      { label: "--subject", long: ["--subject"], short: ["t"] },
      { label: "--body", long: ["--body"], short: ["b"] },
    ],
    fileFlag: BODY_FILE_FLAG,
    positionalUrlRepoMode: "single",
    otherValueLong: ["--repo", "--author-email", "--match-head-commit"],
    otherValueShort: ["R", "A"],
    boolLong: ["--admin", "--auto", "--delete-branch", "--disable-auto", "--merge", "--rebase", "--squash"],
    boolShort: ["d", "m", "r", "s"],
  },
  "release:create": RELEASE_RULE,
  "release:new": RELEASE_RULE,
  "release:edit": { ...RELEASE_RULE, positionalFilesAfterFirst: false },
  "release:upload": {
    requireFlagMatch: false,
    textFlags: [],
    positionalFilesAfterFirst: true,
    firstPositionalIsTag: true,
    otherValueLong: ["--repo"],
    otherValueShort: ["R"],
    boolLong: ["--clobber"],
    boolShort: [],
  },
};
