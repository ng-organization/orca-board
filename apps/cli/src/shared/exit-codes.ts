import {
  ERROR_EXIT_CATEGORIES,
  type AllErrorCode,
  type ErrorExitCategory,
} from "@orca-board/contract";

export const CLI_EXIT_CODES = {
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  AUTH: 3,
  VERSION_MISMATCH: 4,
  BACKEND_UNAVAILABLE: 5,
  BACKEND_ERROR: 6,
} as const;

export type CliExitCode = (typeof CLI_EXIT_CODES)[keyof typeof CLI_EXIT_CODES];

const EXIT_CODE_BY_CATEGORY: Readonly<Record<ErrorExitCategory, CliExitCode>> = {
  error: CLI_EXIT_CODES.ERROR,
  usage: CLI_EXIT_CODES.USAGE,
  auth: CLI_EXIT_CODES.AUTH,
  version_mismatch: CLI_EXIT_CODES.VERSION_MISMATCH,
  backend_unavailable: CLI_EXIT_CODES.BACKEND_UNAVAILABLE,
  backend_error: CLI_EXIT_CODES.BACKEND_ERROR,
};

export function mapErrorCodeToExitCode(code: AllErrorCode): CliExitCode {
  return EXIT_CODE_BY_CATEGORY[ERROR_EXIT_CATEGORIES[code]];
}
