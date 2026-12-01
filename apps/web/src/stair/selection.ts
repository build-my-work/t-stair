import {
  AuthOrchestrationOperateScope,
  STAIR_QUOTE_MAX_CHARS,
  StairQuote,
  type StairQuoteAction,
  type ScopedThreadRef,
  type StairQuoteRecord,
} from "@t3tools/contracts";
import {
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Schema from "effect/Schema";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { msg } from "gt-react";
import { create } from "zustand";
import { persist } from "zustand/middleware";

import { useComposerDraftStore } from "~/composerDraftStore";
import { toastManager } from "~/components/ui/toast";
import { getProjectFileQueryAtom } from "~/components/files/projectFilesQueryState";
import { flushPendingFileSave } from "~/components/files/fileSaveSessions";
import { m } from "~/i18n/messages";
import { referencedQuoteContexts } from "~/lib/composerContextReferences";
import { randomUUID } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useRightPanelStore } from "~/rightPanelStore";
import { readProject, readThreadShell } from "~/state/entities";
import { projectEnvironment, projectNoteAppendAllowedAtom } from "~/state/projects";
import { readEnvironmentScope } from "~/state/session";

export type QuoteAction = StairQuoteAction;

interface SelectionRequest {
  readonly id: string;
  readonly thread: ScopedThreadRef;
  readonly quote: StairQuote;
  readonly action: Exclude<QuoteAction, "chat">;
}

export const useStairSelection = create<{ request: SelectionRequest | null }>()(() => ({
  request: null,
}));

const useNotePreferences = create<{ targets: Record<string, string> }>()(
  persist(() => ({ targets: {} }), { name: "t3.stair.note-targets" }),
);
const isQuote = Schema.is(StairQuote);

export function readSelectionProject(thread: ScopedThreadRef) {
  const projectId =
    readThreadShell(thread)?.projectId ??
    useComposerDraftStore.getState().getDraftSessionByRef(thread)?.projectId;
  return projectId ? readProject({ environmentId: thread.environmentId, projectId }) : null;
}

function noteKeys(request: SelectionRequest) {
  const projectKey = JSON.stringify([request.quote.environmentId, request.quote.projectId]);
  return [JSON.stringify([projectKey, request.thread.threadId]), projectKey] as const;
}

export function preferredNote(request: SelectionRequest): string {
  const [threadKey, projectKey] = noteKeys(request);
  const { targets } = useNotePreferences.getState();
  return targets[threadKey] ?? targets[projectKey] ?? "";
}

export function offerNoteRetry(request: SelectionRequest, error?: string): void {
  const toastId = toastManager.add({
    type: error === undefined ? "info" : "error",
    title: error ?? m(msg("Selection kept for your note")),
    actionProps: {
      children: m(msg("Choose note file…")),
      onClick: () => {
        if (useStairSelection.getState().request !== null) return;
        toastManager.close(toastId);
        useStairSelection.setState({ request });
      },
    },
  });
}

export function addQuoteToComposer(thread: ScopedThreadRef, quote: StairQuote): boolean {
  if (
    thread.environmentId !== quote.environmentId ||
    readSelectionProject(thread)?.id !== quote.projectId ||
    !readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope)
  ) {
    toastManager.add({
      type: "error",
      title: m(msg("The selection could not be saved.")),
      description: quote.text,
    });
    return false;
  }
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(thread);
  const records = referencedQuoteContexts(draft?.prompt ?? "", draft?.quoteContexts);
  if (records.length >= 20) {
    toastManager.add({
      type: "warning",
      title: m(msg("Remove a quotation before adding another.")),
    });
    return false;
  }
  const record: StairQuoteRecord = {
    version: 1,
    kind: "stair-doc-quote",
    contextId: toKindScopedComposerContextId("stair-doc-quote", randomUUID()),
    label: sanitizeComposerContextLabel(quote.text.slice(0, 100), "stair-doc-quote"),
    payload: quote,
  };
  store.setQuoteContexts(thread, [...records, record]);
  return true;
}

export async function appendSelectionNote(
  request: SelectionRequest,
  relativePath: string,
  create: boolean,
): Promise<string | null> {
  if (!appAtomRegistry.get(projectNoteAppendAllowedAtom(request.thread.environmentId)))
    return m(msg("The selection could not be saved."));
  const project = readSelectionProject(request.thread);
  if (project?.id !== request.quote.projectId) return m(msg("The source project is unavailable."));
  const saved = await flushPendingFileSave({
    environmentId: request.quote.environmentId,
    cwd: project.workspaceRoot,
    relativePath,
  });
  if (!saved) return m(msg("Resolve the note's pending edits before appending a selection."));
  const result = await runAtomCommand(appAtomRegistry, projectEnvironment.appendNote, {
    environmentId: request.quote.environmentId,
    input: {
      projectId: request.quote.projectId,
      relativePath,
      create,
      quote: request.quote,
      requestId: request.id,
    },
  });
  if (result._tag !== "Success") {
    if (result._tag === "Failure") {
      const failure = Option.getOrUndefined(Cause.findErrorOption(result.cause));
      if (failure instanceof Error) return failure.message;
    }
    return m(msg("The selection could not be saved."));
  }
  const writtenPath = result.value.relativePath;
  const [threadKey, projectKey] = noteKeys(request);
  useNotePreferences.setState(({ targets }) => ({
    targets: { ...targets, [threadKey]: writtenPath, [projectKey]: writtenPath },
  }));
  appAtomRegistry.refresh(
    getProjectFileQueryAtom(request.quote.environmentId, project.workspaceRoot, writtenPath),
  );
  toastManager.add({
    type: "success",
    title: m(msg("Selection saved to note")),
    description: writtenPath,
    actionProps: {
      children: m(msg("Open note")),
      onClick: () =>
        useRightPanelStore.getState().openFile(request.thread, writtenPath, undefined, "kept", "project"),
    },
  });
  return null;
}

export function createSelectionQuote(
  thread: ScopedThreadRef,
  source: StairQuote["source"],
  text: string,
): StairQuote | null {
  const project = readSelectionProject(thread);
  if (project === null) {
    toastManager.add({
      type: "error",
      title: m(msg("The source project is unavailable.")),
      description: text.slice(0, STAIR_QUOTE_MAX_CHARS),
    });
    return null;
  }
  const quote = {
    environmentId: thread.environmentId,
    projectId: project.id,
    threadId: thread.threadId,
    source,
    text: text.trim().slice(0, STAIR_QUOTE_MAX_CHARS),
  };
  if (!isQuote(quote)) {
    toastManager.add({
      type: "error",
      title: m(msg("The selection could not be saved.")),
      description: text.slice(0, STAIR_QUOTE_MAX_CHARS),
    });
    return null;
  }
  return quote;
}

export function requestSelection(
  thread: ScopedThreadRef,
  source: StairQuote["source"],
  text: string,
  action: QuoteAction,
  requestId: string,
): void {
  const quote = createSelectionQuote(thread, source, text);
  if (quote === null) return;
  if (action === "chat") {
    if (addQuoteToComposer(thread, quote)) {
      toastManager.add({ type: "success", title: m(msg("Selection added to composer")) });
    }
    return;
  }
  if (
    (action === "note" || action === "choose-note") &&
    !appAtomRegistry.get(projectNoteAppendAllowedAtom(thread.environmentId))
  ) {
    toastManager.add({
      type: "error",
      title: m(msg("The selection could not be saved.")),
      description: quote.text,
    });
    return;
  }
  const request = { id: requestId, thread, quote, action };
  const path = preferredNote(request);
  if (action === "note" && path) {
    void appendSelectionNote(request, path, false).then((error) => {
      if (error === null) return;
      if (useStairSelection.getState().request !== null) {
        offerNoteRetry(request, error);
        return;
      }
      toastManager.add({ type: "error", title: error });
      useStairSelection.setState({ request });
    });
    return;
  }
  useStairSelection.setState({ request });
}
