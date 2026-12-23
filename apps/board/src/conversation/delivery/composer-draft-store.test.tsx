// @vitest-environment happy-dom
import { AgentIdSchema } from "@orca-board/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { useComposerDraft } from "../composer/use-composer.ts";
import { ComposerDraftStore } from "./composer-draft-store.ts";

const AGENT_ID = AgentIdSchema.parse("m1:t1");
const UPLOADED = {
  imageId: "img:draftstore000001", agentId: AGENT_ID, mimeType: "image/png", sizeBytes: 4, expiresAt: "2026-12-20T10:00:00.000Z",
};

afterEach(cleanup);

function mountDraft(store: ComposerDraftStore) {
  const reply = Promise.withResolvers<Response>();
  const requests: Request[] = [];
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => "tok-draft",
    fetch: (input, init) => {
      requests.push(input instanceof Request ? input : new Request(input, init));
      return reply.promise;
    },
  });
  const queryClient = new QueryClient();
  const wrapper = (props: { readonly children: ReactNode }) => <QueryClientProvider client={queryClient}>{props.children}</QueryClientProvider>;
  const view = renderHook(
    () => useComposerDraft({ apiBundle, store, draftKey: AGENT_ID, onUnauthorized: () => undefined, onVersionMismatch: () => undefined }),
    { wrapper },
  );
  return {
    view, requests, queryClient,
    addImage: () => {
      const file = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });
      act(() => { view.result.current.uploadQueue.enqueueFiles([file], AGENT_ID, "idle"); });
    },
    finishUpload: () => {
      reply.resolve(new Response(JSON.stringify(UPLOADED), { status: 200, headers: { "content-type": "application/json" } }));
    },
  };
}

it("an upload that finishes after the page is gone still lands in that agent's draft", async () => {
  const store = new ComposerDraftStore();
  const draft = mountDraft(store);
  draft.addImage();
  await waitFor(() => { expect(draft.requests).toHaveLength(1); });
  draft.view.unmount();
  draft.finishUpload();
  await waitFor(() => { expect(store.read(AGENT_ID).images).toMatchObject([{ status: "ready", imageId: UPLOADED.imageId }]); });
});

it("sign-out drops drafts, and an upload finishing afterwards writes nothing back", async () => {
  const store = new ComposerDraftStore();
  const signal = store.signalOf(AGENT_ID);
  const draft = mountDraft(store);
  draft.addImage();
  await waitFor(() => { expect(draft.requests).toHaveLength(1); });
  expect(store.hasUnsent(() => true)).toBe(true);

  act(() => { store.clearAll(); });
  expect(signal.aborted).toBe(true);
  expect(store.signalOf(AGENT_ID).aborted).toBe(false);
  draft.finishUpload();
  await waitFor(() => { expect(draft.queryClient.isMutating()).toBe(0); });
  expect(store.getSnapshot().size).toBe(0);
  expect(store.hasUnsent(() => true)).toBe(false);
});

it("when the agent leaves, the text stays and the image goes, even if its upload finishes later", async () => {
  const store = new ComposerDraftStore();
  const draft = mountDraft(store);
  draft.addImage();
  await waitFor(() => { expect(draft.requests).toHaveLength(1); });
  act(() => { draft.view.result.current.setText("keep me"); draft.view.result.current.setSubmitting(true); });

  act(() => { store.agentLeft(AGENT_ID); });
  draft.finishUpload();
  await waitFor(() => { expect(draft.queryClient.isMutating()).toBe(0); });
  expect(store.read(AGENT_ID)).toMatchObject({ text: "keep me", images: [], submitting: false });
  expect(store.hasUnsent(() => false)).toBe(false);
});

it("never reuses an image id, not even after sign-out", () => {
  const store = new ComposerDraftStore();
  const first = store.nextImageLocalId();
  store.clearAll();
  expect(store.nextImageLocalId()).not.toBe(first);
});
