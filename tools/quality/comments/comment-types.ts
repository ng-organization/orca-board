export interface CommentViolation {
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

export interface ExtractedComment {
  readonly text: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface CommentMarkerContext {
  readonly filePath: string;
  readonly content: string;
  readonly comment: ExtractedComment;
  readonly trimmedBody: string;
  readonly linePrefix: string;
}

export interface CommentMarkerRule {
  readonly id: string;
  readonly matches: (context: CommentMarkerContext) => boolean;
}

export interface CommentCheckResult {
  readonly ok: boolean;
  readonly checkedFiles: number;
  readonly violations: readonly CommentViolation[];
}

export interface CommentSegment {
  readonly comments: readonly ExtractedComment[];
  readonly text: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly startOffset: number;
  readonly endOffset: number;
}
