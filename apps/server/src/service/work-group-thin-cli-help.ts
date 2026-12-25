/** 角色手里的 `orca` 自己认的命令；`orca --help` 照这张表列。 */
const COMMANDS: readonly (readonly [command: string, about: string])[] = [
  ["work-group report <done|decide|stuck>", "Report progress to the lead or owner"],
  ["work-group list", "List work groups"],
  ["work-group start", "Start a work group for an issue"],
  ["work-group dispatch", "Start a dispatcher for an event"],
  ["work-group queue [group]", "Replace the issue queue of a work group"],
  ["work-group get [group]", "Show a work group"],
  ["work-group answer <entry-id> <text>", "Answer a decision a role asked for"],
  ["work-group wait [group]", "Wait for new inbox entries"],
  ["work-group spawn [group]", "Start a role in a work group"],
  ["work-group disband [group]", "Disband a work group"],
  ["work-group merge [group]", "Request merging a pull request"],
  ["work-group device check <machine>", "Check whether a device is ready"],
  ["slots list", "List concurrency slots"],
  ["slots acquire", "Acquire a concurrency slot"],
  ["slots release", "Release a concurrency slot"],
  ["journal note", "Record a note in the work journal"],
  ["journal list-by-issue", "List the journal of one issue"],
  ["journal list-by-time", "List journal entries in a time range"],
  ["journal list-open", "List issues that are not done yet"],
];

const COLUMN = Math.max(...COMMANDS.map(([command]) => command.length)) + 2;

const HELP_TEXT = [
  "Usage: orca <command> [flags]",
  "",
  "Commands:",
  ...COMMANDS.map(([command, about]) => `  ${command.padEnd(COLUMN)}${about}`),
  "",
  "Merge queue options (work-group merge):",
  "  --move-forward  Move ahead of queued PRs without cancelling running checks (must wait for running PRs to finish).",
  "  --jump          Jump to the front of the queue; cancels and reruns checks already running (requires --confirm-jump).",
  "  --confirm-jump  Confirm interrupting running merge queue checks when using --jump.",
  "",
].join("\n");

export const CLI_HELP_SECTION = `const HELP_TEXT = ${JSON.stringify(HELP_TEXT)};`;
