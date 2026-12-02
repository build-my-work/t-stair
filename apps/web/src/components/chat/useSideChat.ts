import { msg } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import type {
  ModelSelection,
  RuntimeMode,
  ScopedThreadRef,
  StairQuote,
  ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useRef } from "react";

import { newMessageId, newThreadId } from "~/lib/utils";
import { addQuoteToComposer } from "~/stair/selection";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../../rightPanelStore";
import { readThreadShell, waitForThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";

export type SideChatMessage = Pick<
  StartThreadTurnInput["message"],
  "text" | "attachments" | "context"
> & { readonly titleSeed: string };

export interface SideChatQuoteRequest {
  readonly quote: StairQuote;
  readonly onOpened: (threadId: ThreadId) => void;
}

type SideChatContent = { readonly message: SideChatMessage } | SideChatQuoteRequest;

function readActiveSideChat(parentRef: ScopedThreadRef): ScopedThreadRef | null {
  const surface = selectActiveRightPanelSurface(
    useRightPanelStore.getState().byThreadKey,
    parentRef,
  );
  if (surface?.kind !== "thread") return null;
  const target = scopeThreadRef(parentRef.environmentId, surface.threadId);
  const shell = readThreadShell(target);
  if (
    shell?.lineage.sideChat !== true ||
    shell.lineage.parentThreadId !== parentRef.threadId ||
    shell.archivedAt !== null ||
    shell.deletedAt !== null
  )
    return null;
  return target;
}

/**
 * Adds a quotation to the active side chat when available. Otherwise forks
 * the parent's latest stable point and opens the new tab.
 */
export function useSideChat(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly readSettings: () => {
    readonly runtimeMode: RuntimeMode;
    readonly modelSelection: ModelSelection | undefined;
  };
  readonly onError: (message: string) => void;
}) {
  const pendingRef = useRef(false);
  const forkSideChat = useAtomCommand(threadEnvironment.forkSideChat, { reportFailure: false });
  const deleteThread = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const setThreadRuntimeMode = useOrchestrationCommand(threadEnvironment.setRuntimeMode, {
    reportFailure: false,
  });
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const reportFailure = (
    failure: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
    fallback: string,
  ) => {
    if (isAtomCommandInterrupted(failure)) return;
    const error = squashAtomCommandFailure(failure);
    input.onError(thrownErrorMessage(error, m) ?? fallback);
  };
  const start = async (threadRef: ScopedThreadRef, content: SideChatContent | undefined) => {
    const { runtimeMode, modelSelection } = input.readSettings();
    const targetThreadId = newThreadId();
    const fork = await forkSideChat({
      environmentId: threadRef.environmentId,
      // oxlint-disable-next-line t3code/no-untranslated-copy -- stored on the server as the thread title, shared by every viewer
      input: { sourceThreadId: threadRef.threadId, targetThreadId, title: "Side chat" },
    });
    if (fork._tag === "Failure") {
      reportFailure(fork, m(msg("Could not start a side chat.")));
      return false;
    }
    // Drops the empty side chat a failed start leaves behind; one that got its message stays.
    const discard = () =>
      void deleteThread({
        environmentId: threadRef.environmentId,
        input: { threadId: targetThreadId, onlyIfUnused: true },
      });
    const targetRef = scopeThreadRef(threadRef.environmentId, targetThreadId);
    if (!(await waitForThreadShell(targetRef))) {
      input.onError(m(msg("The side chat was created, but it did not reach this client.")));
      discard();
      return false;
    }
    const sideChat = readThreadShell(targetRef);
    if (sideChat === null) {
      input.onError(m(msg("The side chat is no longer available.")));
      discard();
      return false;
    }
    if (runtimeMode !== sideChat.runtimeMode) {
      const mode = await setThreadRuntimeMode({
        environmentId: threadRef.environmentId,
        input: { threadId: targetThreadId, runtimeMode, createdAt: new Date().toISOString() },
      });
      if (mode._tag === "Failure") {
        reportFailure(mode, m(msg("Could not set the side chat's permission mode.")));
        discard();
        return false;
      }
    }
    const quoteRequest = content && "quote" in content ? content : undefined;
    // Send before showing the tab: closing a tab whose side chat has no run deletes it.
    if (content && "message" in content) {
      const { titleSeed, ...message } = content.message;
      const turn = await startThreadTurn({
        environmentId: threadRef.environmentId,
        input: {
          threadId: targetThreadId,
          message: { messageId: newMessageId(), role: "user", ...message },
          ...(modelSelection === undefined ? {} : { modelSelection }),
          titleSeed,
          runtimeMode,
          interactionMode: "default",
          createdAt: new Date().toISOString(),
        },
      });
      if (turn._tag === "Failure") {
        reportFailure(turn, m(msg("Could not send the side chat message.")));
        discard();
        return false;
      }
    } else {
      if (quoteRequest && !addQuoteToComposer(targetRef, quoteRequest.quote)) {
        discard();
        return false;
      }
      if (modelSelection !== undefined) {
        useComposerDraftStore.getState().setModelSelection(targetRef, modelSelection);
      }
    }
    useRightPanelStore.getState().openThread(threadRef, targetThreadId);
    quoteRequest?.onOpened(targetThreadId);
    return true;
  };
  const open = async (content?: SideChatContent) => {
    const { threadRef } = input;
    if (!threadRef) return false;
    if (content && "quote" in content) {
      const target = readActiveSideChat(threadRef);
      if (target) {
        if (!addQuoteToComposer(target, content.quote)) return false;
        content.onOpened(target.threadId);
        return true;
      }
    }
    if (pendingRef.current) return false;
    pendingRef.current = true;
    return start(threadRef, content).finally(() => {
      pendingRef.current = false;
    });
  };
  return { available: input.threadRef !== null, open: useStableCallback(open) };
}
