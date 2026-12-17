import type {
  AgentId,
  ConversationSessionId,
  FileEditDiff,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useMemo, type ReactElement } from "react";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { computeLineDiff, type DiffLine } from "./line-diff.ts";
import { TruncatedOutputLoader } from "./ConversationMessageBubbles.tsx";

export interface FileDiffViewProps {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly agentId: AgentId;
  readonly sessionId: ConversationSessionId;
  readonly diff: FileEditDiff;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

function getDiffPrefix(kind: DiffLine["kind"]): string {
  if (kind === "added") return "+";
  if (kind === "removed") return "-";
  return " ";
}

function FileDiffRows(props: {
  readonly locale: Locale;
  readonly lines: readonly DiffLine[];
}): ReactElement {
  return (
    <div className="file-diff-scroll">
      <table className="file-diff-table">
        <tbody>
          {props.lines.map((line, index) => (
            <tr
              key={`${String(index)}-${line.kind}`}
              className={`diff-row diff-row--${line.kind}`}
            >
              <td className="diff-gutter">
                {line.oldLine !== null
                  ? t(props.locale, "conversation.diff_line_number", {
                      line: line.oldLine,
                    })
                  : null}
              </td>
              <td className="diff-gutter">
                {line.newLine !== null
                  ? t(props.locale, "conversation.diff_line_number", {
                      line: line.newLine,
                    })
                  : null}
              </td>
              <td className="diff-code">
                {t(props.locale, "conversation.raw_text", {
                  text: `${getDiffPrefix(line.kind)}${line.text}`,
                })}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function FileDiffView(props: FileDiffViewProps): ReactElement {
  const { locale, diff } = props;
  const computed = useMemo(
    () => computeLineDiff(diff.before, diff.after),
    [diff.before, diff.after],
  );

  return (
    <div className="file-diff-view" data-testid="file-diff-view">
      <div className="file-diff-header">
        <code className="file-diff-path">
          {t(locale, "conversation.diff_path", { path: diff.path })}
        </code>
        <span className="file-diff-stats">
          {t(locale, "conversation.diff_summary", {
            added: computed.addedCount,
            removed: computed.removedCount,
          })}
        </span>
        {diff.truncated ? (
          <span className="truncated-pill">
            {t(locale, "conversation.truncated_badge")}
          </span>
        ) : null}
      </div>
      <FileDiffRows locale={locale} lines={computed.lines} />
      {diff.truncated && diff.outputId !== null ? (
        <TruncatedOutputLoader
          locale={locale}
          apiBundle={props.apiBundle}
          agentId={props.agentId}
          sessionId={props.sessionId}
          outputId={diff.outputId}
          onUnauthorized={props.onUnauthorized}
          onVersionMismatch={props.onVersionMismatch}
        />
      ) : null}
    </div>
  );
}
