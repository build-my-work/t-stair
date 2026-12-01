import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  MessageId,
  type AssistantCitation,
  type ContextMenuItem,
  type ScopedThreadRef,
  type StairQuote,
  type StairQuoteAction,
} from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { EllipsisIcon, QuoteIcon } from "lucide-react";
import { type MouseEvent, use, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  captureAssistantTextSelection,
  type AssistantCitationSourceAnchor,
} from "~/lib/assistantTextSelection";
import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionActionPosition,
  type SelectionActionPoint,
} from "~/lib/selectionActions";
import { Button } from "../ui/button";
import { BackgroundThreadContext } from "./backgroundThread";
import { createSelectionQuote, requestSelection } from "~/stair/selection";
import { readThreadShell } from "~/state/entities";
import { stairNoteMenu, useStairNoteOptions } from "~/stair/noteOptions";
import { ensureLocalApi } from "~/localApi";
import { contextMenuSourceOf } from "~/contextMenuSource";
import { randomUUID } from "~/lib/utils";
import { cancelWorkspaceFocusRequest, requestSideChatComposerFocus } from "~/lib/workspaceFocus";
import type { SideChatQuoteRequest } from "./useSideChat";

export function AssistantSelectionToolbar({
  viewport,
  threadRef,
  onCite,
  onAskInSideChat,
}: {
  viewport: HTMLElement | null;
  threadRef: ScopedThreadRef;
  onCite: (citation: AssistantCitation, sourceAnchor: AssistantCitationSourceAnchor) => boolean;
  onAskInSideChat?: ((request: SideChatQuoteRequest) => void) | null | undefined;
}) {
  const router = useRouter();
  const [selection, setSelection] = useState<{
    requestId: string;
    citation: AssistantCitation;
    position: SelectionActionPoint;
    sourceAnchor: AssistantCitationSourceAnchor;
    userMessage: boolean;
  } | null>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const backgroundThread = use(BackgroundThreadContext);
  const gt = useGT();
  const [note, ...noteDestinations] = stairNoteMenu(useStairNoteOptions(threadRef), useMessages());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the toolbar DOM node and clamps its position inside the window before paint
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !selection) return;
    const rect = toolbar.getBoundingClientRect();
    toolbar.style.left = `${Math.max(8, Math.min(selection.position.x, window.innerWidth - rect.width - 8))}px`;
    toolbar.style.top = `${Math.max(8, Math.min(selection.position.y, window.innerHeight - rect.height - 8))}px`;
  }, [selection]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document selectionchange and keydown to track text selections in the viewport
  useEffect(() => {
    if (!viewport) return;
    const clear = () => setSelection(null);
    const update = (pointer: SelectionActionPoint | null) => {
      const nativeSelection = window.getSelection();
      const captured = captureAssistantTextSelection(viewport, nativeSelection, true);
      const userMessageId = captured?.source.dataset.stairUserCitationSource;
      const messageId = userMessageId ?? captured?.source.dataset.assistantCitationSource;
      if (!captured || !messageId) {
        clear();
        return;
      }
      const rect = captured.range.getBoundingClientRect();
      const viewportRect = viewport.getBoundingClientRect();
      if (!isSelectionRectVisible(rect, [viewportRect])) {
        clear();
        return;
      }
      // A selection can cross blocks with different clipping ancestors.
      const common = captured.range.commonAncestorContainer;
      const walker = document.createTreeWalker(common, NodeFilter.SHOW_TEXT);
      let node = common.nodeType === Node.TEXT_NODE ? common : walker.nextNode();
      let visible = false;
      for (; node && !visible; node = walker.nextNode()) {
        if (!captured.range.intersectsNode(node)) continue;
        if (node.parentElement && getComputedStyle(node.parentElement).userSelect === "none")
          continue;
        const fragment = document.createRange();
        fragment.selectNodeContents(node);
        if (node === captured.range.startContainer) {
          fragment.setStart(node, captured.range.startOffset);
        }
        if (node === captured.range.endContainer) {
          fragment.setEnd(node, captured.range.endOffset);
        }
        if (!fragment.toString().trim()) continue;
        const lines = Array.from(fragment.getClientRects());
        if (!lines.some((line) => isSelectionRectVisible(line, [viewportRect]))) continue;
        const clips: Pick<DOMRect, "left" | "right" | "top" | "bottom">[] = [viewportRect];
        for (
          let element = node.parentElement;
          element && element !== viewport;
          element = element.parentElement
        ) {
          const style = getComputedStyle(element);
          const clipX = style.overflowX !== "visible";
          const clipY = style.overflowY !== "visible";
          if (!clipX && !clipY) continue;
          const bounds = element.getBoundingClientRect();
          const left = bounds.left + element.clientLeft;
          const top = bounds.top + element.clientTop;
          clips.push({
            left: clipX ? left : -Infinity,
            right: clipX ? left + element.clientWidth : Infinity,
            top: clipY ? top : -Infinity,
            bottom: clipY ? top + element.clientHeight : Infinity,
          });
        }
        visible = lines.some((line) => isSelectionRectVisible(line, clips));
      }
      if (!visible) {
        clear();
        return;
      }
      const rects = captured.range.getClientRects();
      const pointerOnText =
        pointer !== null &&
        Array.from(rects).some(
          (line) =>
            pointer.x >= line.left - 8 &&
            pointer.x <= line.right + 8 &&
            pointer.y >= line.top - 8 &&
            pointer.y <= line.bottom + 8,
        );
      setSelection({
        requestId: randomUUID(),
        sourceAnchor: { source: captured.source, range: captured.range, viewport },
        userMessage: userMessageId !== undefined,
        citation: {
          version: 1,
          ...threadRef,
          messageId: MessageId.make(messageId),
          ...captured.selector,
        },
        position: resolveSelectionActionPosition({
          bounds: viewportRect,
          selectionRect: rects.item(rects.length - 1) ?? rect,
          pointer: pointerOnText ? pointer : null,
          viewport: { width: window.innerWidth, height: window.innerHeight },
        }),
      });
    };
    const actions = observeSelectionActions({
      element: viewport,
      getActionElement: () => toolbarRef.current,
      restoreAfterScroll: true,
      immediateMultiClick: true,
      onSelection: update,
      onDismiss: clear,
    });
    actionsRef.current = actions;
    const focusActions = (event: KeyboardEvent) => {
      const toolbar = toolbarRef.current;
      if (
        event.key !== "Tab" ||
        event.shiftKey ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.isComposing ||
        event.defaultPrevented ||
        !toolbar ||
        toolbar.contains(event.target as Node)
      ) {
        return;
      }
      const first = toolbar.querySelector<HTMLButtonElement>("button:not(:disabled)");
      if (!first) return;
      event.preventDefault();
      event.stopPropagation();
      first.focus({ preventScroll: true });
    };
    // Tab belongs to the foreground chat; a background timeline only follows its selection.
    if (!backgroundThread) document.addEventListener("keydown", focusActions, true);
    document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      document.removeEventListener("keydown", focusActions, true);
      document.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
      actionsRef.current = null;
    };
  }, [backgroundThread, threadRef, viewport]);

  if (!selection) return null;
  const tooLong = selection.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
  };
  const cite = () => {
    if (tooLong || !onCite(selection.citation, selection.sourceAnchor)) return false;
    window.getSelection()?.removeAllRanges();
    dismiss();
    return true;
  };
  const quoteSource = (): StairQuote["source"] => ({
    kind: "chat",
    ...(selection.userMessage ? { role: "user" as const } : {}),
    threadId: threadRef.threadId,
    messageId: selection.citation.messageId,
    title: (readThreadShell(threadRef)?.title ?? "").slice(0, 200),
    selector: {
      start: selection.citation.start,
      end: selection.citation.end,
      prefix: selection.citation.prefix,
      suffix: selection.citation.suffix,
    },
  });
  const keepQuotation = (action: StairQuoteAction) => {
    if (tooLong) return;
    requestSelection(
      router,
      threadRef,
      quoteSource(),
      selection.citation.text,
      action,
      selection.requestId,
    );
    dismiss();
  };
  const askInSideChat = () => {
    if (tooLong || !onAskInSideChat) return;
    const quote = createSelectionQuote(threadRef, quoteSource(), selection.citation.text);
    if (quote === null) return;
    const nativeSelection = window.getSelection();
    const range = nativeSelection?.rangeCount === 1 ? nativeSelection.getRangeAt(0) : null;
    onAskInSideChat({
      quote,
      onOpened: (targetThreadId) => {
        if (nativeSelection?.rangeCount === 1 && nativeSelection.getRangeAt(0) === range) {
          nativeSelection.removeAllRanges();
          dismiss();
        } else if (nativeSelection?.isCollapsed === false) {
          // Opening the panel schedules focus, which would clear the newer selection.
          cancelWorkspaceFocusRequest();
          return;
        }
        requestSideChatComposerFocus(targetThreadId);
      },
    });
  };
  const showChatDestinations = onAskInSideChat === undefined;
  const openQuotationMenu = (event: MouseEvent<HTMLButtonElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    const { contextMenu } = ensureLocalApi();
    const items: ContextMenuItem<StairQuoteAction>[] = [];
    if (showChatDestinations) {
      items.push(
        { id: "choose-chat", label: gt("Add to another chat…") },
        { id: "new-chat", label: gt("New Chat") },
      );
    }
    items.push(...noteDestinations);
    void contextMenu
      .show(items, { x: bounds.left, y: bounds.bottom }, contextMenuSourceOf(event))
      .then((action) => {
        if (action) keepQuotation(action);
      });
  };
  return createPortal(
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label={gt("Selected text")}
      className="fixed z-50 flex max-w-[calc(100vw-1rem)] flex-wrap gap-1"
      style={{ left: selection.position.x, top: selection.position.y }}
      onPointerDown={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          dismiss();
        }
      }}
    >
      <Button
        type="button"
        size="xs"
        variant="glass"
        disabled={tooLong}
        aria-label={
          tooLong
            ? gt("Selection is too long to cite")
            : selection.userMessage
              ? gt("Add Chat")
              : gt("Cite selection in composer")
        }
        onClick={() => (selection.userMessage ? keepQuotation("chat") : cite())}
      >
        <QuoteIcon aria-hidden="true" className="size-3.5" />
        {tooLong
          ? gt("Shorten selection")
          : selection.userMessage
            ? gt("Add Chat")
            : gt("Cite", { $context: "verb, button that quotes the selected text" })}
      </Button>
      {onAskInSideChat ? (
        <Button type="button" size="xs" variant="glass" disabled={tooLong} onClick={askInSideChat}>
          {gt("Ask in side chat")}
        </Button>
      ) : null}
      {note ? (
        <Button
          type="button"
          size="xs"
          variant="glass"
          disabled={tooLong}
          onClick={() => keepQuotation("note")}
        >
          {note.label}
        </Button>
      ) : null}
      {showChatDestinations || note ? (
        <Button
          type="button"
          size="icon-xs"
          variant="glass"
          disabled={tooLong}
          aria-label={gt("More quotation actions")}
          onClick={openQuotationMenu}
        >
          <EllipsisIcon aria-hidden="true" />
        </Button>
      ) : null}
    </div>,
    document.body,
  );
}
