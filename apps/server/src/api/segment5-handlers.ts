import type { QuestionServiceError } from "../service/question-service.ts";
import { buildOrpcError } from "./segment3-handlers.ts";

function throwObservedQuestionError(
  err: Extract<
    QuestionServiceError,
    {
      readonly code:
        | "QUESTION_NOT_ANSWERABLE_ON_BOARD"
        | "OBSERVED_SCREEN_MISMATCH"
        | "OBSERVED_FREE_TEXT_NOT_ALLOWED";
    }
  >,
): never {
  switch (err.code) {
    case "QUESTION_NOT_ANSWERABLE_ON_BOARD":
      throw buildOrpcError(
        "QUESTION_NOT_ANSWERABLE_ON_BOARD",
        409,
        { questionId: err.questionId, reason: err.reason },
        false,
        "answer_in_terminal",
      );
    case "OBSERVED_SCREEN_MISMATCH":
      throw buildOrpcError(
        "OBSERVED_SCREEN_MISMATCH",
        409,
        { questionId: err.questionId, reason: err.reason },
        false,
        "answer_in_terminal",
      );
    case "OBSERVED_FREE_TEXT_NOT_ALLOWED":
      throw buildOrpcError(
        "OBSERVED_FREE_TEXT_NOT_ALLOWED",
        400,
        { questionId: err.questionId, reason: err.reason },
        false,
        "fix_input",
      );
  }
}

export function throwQuestionServiceError(err: QuestionServiceError): never {
  switch (err.code) {
    case "FORBIDDEN":
      throw buildOrpcError("FORBIDDEN", 403, { identity: err.identity, procedure: err.procedure }, false, "request_owner_action");
    case "AGENT_NOT_FOUND":
      throw buildOrpcError("AGENT_NOT_FOUND", 404, { agentId: err.agentId }, false, "verify_agent_id");
    case "QUESTION_NOT_FOUND":
      throw buildOrpcError("QUESTION_NOT_FOUND", 404, { questionId: err.questionId }, false, "reregister_question");
    case "QUESTION_ALREADY_RESOLVED":
      throw buildOrpcError("QUESTION_ALREADY_RESOLVED", 409, { questionId: err.questionId, status: err.status }, false, "refresh_questions");
    case "QUESTION_CHANGED":
      throw buildOrpcError("QUESTION_CHANGED", 409, { questionId: err.questionId }, false, "refresh_questions");
    case "BOARD_DEVICE_CREDENTIAL_REQUIRED":
      throw buildOrpcError("BOARD_DEVICE_CREDENTIAL_REQUIRED", 403, { procedure: err.procedure }, false, "use_paired_board_device");
    case "INVALID_QUESTION_ANSWER":
      throw buildOrpcError("INVALID_QUESTION_ANSWER", 400, { questionId: err.questionId, reason: err.reason }, false, "fix_input");
    case "QUESTION_NOT_ANSWERABLE_ON_BOARD":
    case "OBSERVED_SCREEN_MISMATCH":
    case "OBSERVED_FREE_TEXT_NOT_ALLOWED":
      return throwObservedQuestionError(err);
  }
}
