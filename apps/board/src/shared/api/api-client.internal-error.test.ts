import { ORPCError } from "@orpc/client";
import { expect, it } from "vitest";
import { extractInternalErrorDetail } from "./api-client.ts";

it("extracts InternalErrorDetail when INTERNAL_ERROR carries a valid errorId", () => {
  const tracked = new ORPCError("INTERNAL_ERROR", {
    status: 500,
    data: {
      params: { errorId: "E-7K9M2Q", step: "conversations.get", summary: "locate failed" },
      retryable: false,
      aiHint: "report_internal_error",
    },
  });
  expect(extractInternalErrorDetail(tracked)).toEqual({
    errorId: "E-7K9M2Q",
    step: "conversations.get",
    summary: "locate failed",
    retryable: false,
  });

  const retryableTracked = new ORPCError("INTERNAL_ERROR", {
    status: 500,
    data: { params: { errorId: "E-AB12CD" }, retryable: true },
  });
  expect(extractInternalErrorDetail(retryableTracked)).toEqual({
    errorId: "E-AB12CD",
    step: null,
    summary: null,
    retryable: true,
  });
});

it("returns null when errorId is missing, invalid, or error is not INTERNAL_ERROR", () => {
  const missingId = new ORPCError("INTERNAL_ERROR", {
    status: 500,
    data: { params: { step: "conversations.get", summary: "no id" }, retryable: false },
  });
  expect(extractInternalErrorDetail(missingId)).toBeNull();

  const badId = new ORPCError("INTERNAL_ERROR", {
    status: 500,
    data: { params: { errorId: "INVALID", step: "conversations.get" }, retryable: false },
  });
  expect(extractInternalErrorDetail(badId)).toBeNull();

  const nonInternal = new ORPCError("BACKEND_UNAVAILABLE", {
    status: 503,
    data: { params: { errorId: "E-7K9M2Q" }, retryable: true },
  });
  expect(extractInternalErrorDetail(nonInternal)).toBeNull();
  expect(extractInternalErrorDetail(new Error("boom"))).toBeNull();
});
