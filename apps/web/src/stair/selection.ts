import {
  AuthOrchestrationOperateScope,
  ProjectNotionNoteError,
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
import type { AnyRouter } from "@tanstack/react-router";
import { isAtomCommandInterrupted, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Schema from "effect/Schema";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { RpcClientError } from "effect/rpc/RpcClientError";
import { msg } from "gt-react";
import { create } from "zustand";
import { persist } from "zustand/middleware";

import { useComposerDraftStore } from "~/composerDraftStore";
import { openProjectNotionPage } from "~/browser/openProjectNotionPage";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { getProjectFileQueryAtom } from "~/components/files/projectFilesQueryState";
import { flushPendingFileSave } from "~/components/files/fileSaveSessions";
import { m, type MessageResolver } from "~/i18n/messages";
import { referencedQuoteContexts } from "~/lib/composerContextReferences";
import { randomUUID } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { rightPanelHostRef, useRightPanelStore } from "~/rightPanelStore";
import { readProject, readThreadShell } from "~/state/entities";
import { projectEnvironment, projectNoteAppendAllowedAtom } from "~/state/projects";
import { previewEnvironment } from "~/state/preview";
import { readEnvironmentScope } from "~/state/session";
import {
  buildThreadRouteParams,
  isThreadRoutePathname,
  resolveThreadRouteTarget,
} from "~/threadRoutes";
import { readStairNoteOptions } from "./noteOptions";

export type QuoteAction = StairQuoteAction;

export interface SelectionRequest {
  readonly id: string;
  readonly thread: ScopedThreadRef;
  readonly quote: StairQuote;
  readonly action: Exclude<QuoteAction, "chat">;
  readonly fromPopout: boolean;
  readonly notion?: {
    readonly rootPageId: string;
    readonly openPage: (url: string) => Promise<void>;
  };
}

type NoteSaveIssue = string | { readonly checkNotionPageUrl: string };

export function isNoteAction(action: QuoteAction): boolean {
  return action === "note" || action === "choose-note" || action === "new-note";
}

export const useStairSelection = create<{ request: SelectionRequest | null }>()(() => ({
  request: null,
}));

const useNotePreferences = create<{ targets: Record<string, string> }>()(
  persist(() => ({ targets: {} }), { name: "t3.stair.note-targets" }),
);
const isQuote = Schema.is(StairQuote);
const isNotionError = Schema.is(ProjectNotionNoteError);
const isRpcClientError = Schema.is(RpcClientError);
const notionWriteUnconfirmed = msg("Notion save not confirmed");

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

function createOpenNotionNote(router: AnyRouter, source: ScopedThreadRef) {
  // A side chat's panel host mapping disappears when the user leaves its pane.
  const panelRef = rightPanelHostRef(source);
  return (url: string) => {
    const drafts = useComposerDraftStore.getState();
    const draftId = drafts.getDraftIdByRef(panelRef);
    const promoted = draftId ? drafts.getDraftSession(draftId)?.promotedTo : null;
    const threadRef = promoted ?? panelRef;
    const hrefAtClick = router.state.location.href;
    return openProjectNotionPage({
      threadRef,
      url,
      openPreview: (input) =>
        runAtomCommand(appAtomRegistry, previewEnvironment.open, input, { reportFailure: false }),
      onOpened: async () => {
        if (router.state.location.href !== hrefAtClick) return;
        if (draftId && !promoted) {
          const current = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
          if (current?.kind !== "draft" || current.draftId !== draftId) {
            await router.navigate({ to: "/draft/$draftId", params: { draftId } });
          }
        } else if (!isThreadRoutePathname(router.state.location.pathname, threadRef)) {
          await router.navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(threadRef),
          });
        }
      },
    });
  };
}

function revealSelectionWindow(request: SelectionRequest): void {
  if (request.fromPopout) void window.desktopBridge?.revealWindow();
}

function openSelectionDialog(request: SelectionRequest): void {
  const current = useStairSelection.getState().request;
  if (current === null) useStairSelection.setState({ request });
  else if (current.id !== request.id || current.action !== request.action) {
    offerSelectionRetry(request);
  }
  revealSelectionWindow(request);
}

export function offerSelectionRetry(request: SelectionRequest, issue?: NoteSaveIssue): void {
  const reopenSelection = () => {
    if (useStairSelection.getState().request !== null) return;
    toastManager.close(toastId);
    openSelectionDialog(request);
  };
  const note = isNoteAction(request.action);
  const resumeAction = note
    ? request.notion
      ? msg("Choose Notion page…")
      : msg("Choose note file…")
    : request.action === "new-chat"
      ? msg("New Chat")
      : msg("Add to another chat…");
  const toastId = toastManager.add(
    typeof issue === "object"
      ? stackedThreadToast({
          type: "warning",
          title: m(notionWriteUnconfirmed),
          timeout: 0,
          description: m(msg("Your selection is kept. Check the Notion page before trying again.")),
          actionProps: {
            children: m(msg("Open Notion page")),
            onClick: () => void request.notion?.openPage(issue.checkNotionPageUrl),
          },
          data: {
            secondaryActionProps: {
              children: m(msg("Choose page to retry…")),
              onClick: reopenSelection,
            },
          },
        })
      : {
          type: issue === undefined ? "info" : "error",
          title: issue ?? m(note ? msg("Selection kept for your note") : msg("Add Chat")),
          ...(useStairSelection.getState().request
            ? { timeout: 0, description: request.quote.text }
            : {}),
          actionProps: {
            children: m(resumeAction),
            onClick: reopenSelection,
          },
        },
  );
  if (issue !== undefined) revealSelectionWindow(request);
}

export function notionNoteError(error: unknown, resolve: MessageResolver = m): string {
  if (isNotionError(error)) {
    switch (error.reason) {
      case "connection":
        return resolve(msg("Connect Notion in your Codex provider settings."));
      case "outside-project":
        return resolve(msg("This Notion page is outside the project or can no longer be opened."));
      case "unavailable":
        return resolve(msg("The project's Notion page is unavailable."));
      case "browse-expired":
        return resolve(msg("Reload the Notion page list to continue."));
      case "write-unconfirmed":
        return resolve(notionWriteUnconfirmed);
    }
  }
  return resolve(msg("The selection could not be saved."));
}

export async function saveSelectionNotionNote(
  request: SelectionRequest,
  target: {
    readonly rootPageId: string;
    readonly path: ReadonlyArray<string>;
    readonly newTitle?: string;
    readonly makeDefault: boolean;
  },
): Promise<NoteSaveIssue | null> {
  const result = await runAtomCommand(
    appAtomRegistry,
    projectEnvironment.saveNotionNote,
    {
      environmentId: request.quote.environmentId,
      input: { projectId: request.quote.projectId, quote: request.quote, ...target },
    },
    { reportFailure: false },
  );
  if (result._tag !== "Success") {
    const error = Option.getOrUndefined(Cause.findErrorOption(result.cause));
    if (
      isAtomCommandInterrupted(result) ||
      (isNotionError(error) && error.reason === "write-unconfirmed") ||
      isRpcClientError(error)
    ) {
      const pageId = target.path.at(-1) ?? target.rootPageId;
      return { checkNotionPageUrl: `https://www.notion.so/${pageId}` };
    }
    return notionNoteError(error);
  }
  const { page, defaultSaved } = result.value;
  toastManager.add({
    type: "success",
    title: m(msg("Selection saved to note")),
    description: page.title,
    actionProps: {
      children: m(msg("Open note")),
      onClick: () => void request.notion?.openPage(page.url),
    },
  });
  if (target.makeDefault && !defaultSaved) {
    toastManager.add({
      type: "error",
      title: m(msg("The project's default note could not be saved.")),
    });
  }
  return null;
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
        useRightPanelStore
          .getState()
          .openFile(request.thread, writtenPath, undefined, "kept", "project"),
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
  router: AnyRouter,
  thread: ScopedThreadRef,
  source: StairQuote["source"],
  text: string,
  action: QuoteAction,
  requestId: string,
  sourceWindow: Window = window,
): void {
  const quote = createSelectionQuote(thread, source, text);
  if (quote === null) return;
  if (action === "chat") {
    if (addQuoteToComposer(thread, quote)) {
      toastManager.add({ type: "success", title: m(msg("Selection added to composer")) });
    }
    return;
  }
  const isNote = isNoteAction(action);
  const options = isNote ? readStairNoteOptions(readSelectionProject(thread)) : null;
  if (isNote && !options) {
    toastManager.add({
      type: "error",
      title: m(msg("The selection could not be saved.")),
      description: quote.text,
    });
    return;
  }
  const request = {
    id: requestId,
    thread,
    quote,
    action,
    fromPopout: sourceWindow !== window,
    ...(options?.kind === "notion"
      ? {
          notion: {
            rootPageId: options.rootPageId,
            openPage: createOpenNotionNote(router, thread),
          },
        }
      : {}),
  };
  let pendingWrite: Promise<NoteSaveIssue | null> | undefined;
  if (action === "note") {
    if (options?.kind === "file") {
      const path = preferredNote(request);
      if (path) pendingWrite = appendSelectionNote(request, path, false);
    } else if (options?.defaultNote) {
      const { rootPageId, path } = options.defaultNote;
      pendingWrite = saveSelectionNotionNote(request, {
        rootPageId,
        path,
        makeDefault: false,
      });
    }
  }
  if (!pendingWrite) {
    openSelectionDialog(request);
    return;
  }
  void pendingWrite.then((issue) => {
    if (issue === null) return;
    if (typeof issue !== "string" || useStairSelection.getState().request !== null) {
      offerSelectionRetry(request, issue);
      return;
    }
    toastManager.add({ type: "error", title: issue });
    openSelectionDialog(request);
  });
}
