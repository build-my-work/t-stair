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
import { EllipsisIcon, MessagesSquareIcon, QuoteIcon, Volume2Icon } from "lucide-react";
import { type MouseEvent, use, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  captureAssistantTextSelection,
  type AssistantCitationSourceAnchor,
} from "~/lib/assistantTextSelection";
import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
} from "~/lib/selectionActions";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { Button } from "../ui/button";
import { usePortalContainer } from "../ui/portal-container";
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
  readFromHere,
}: {
  viewport: HTMLElement | null;
  threadRef: ScopedThreadRef;
  onCite?: (citation: AssistantCitation, sourceAnchor: AssistantCitationSourceAnchor) => boolean;
  /** Starts a side chat with the selection in its unsent draft. */
  onAskInSideChat?: ((request: SideChatQuoteRequest) => void) | null | undefined;
  /** Reads a reply aloud from the start of the selection. */
  readFromHere?: {
    readonly canRead: (messageId: MessageId) => boolean;
    readonly read: (messageId: MessageId, node: Node, offset: number) => void;
  };
}) {
  const router = useRouter();
  const [selection, setSelection] = useState<{
    requestId: string;
    citation: AssistantCitation;
    placement: Pick<
      Parameters<typeof resolveSelectionToolbarPosition>[0],
      "bounds" | "selection" | "anchorLeft"
    >;
    sourceAnchor: AssistantCitationSourceAnchor;
    userMessage: boolean;
  } | null>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const backgroundThread = use(BackgroundThreadContext);
  const gt = useGT();
  const view = useOwnerWindow();
  const portalContainer = usePortalContainer();
  const [note, ...noteDestinations] = stairNoteMenu(useStairNoteOptions(threadRef), useMessages());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the toolbar DOM node and places it beside the selection before paint; its size follows the actions shown
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !selection) return;
    const viewport = { width: view.innerWidth, height: view.innerHeight };
    // Set before measuring: a narrow timeline wraps the actions, which changes the height, and
    // an earlier position near the right edge would wrap them sooner.
    toolbar.style.left = "0px";
    toolbar.style.maxWidth = `${resolveSelectionToolbarMaxWidth({ bounds: selection.placement.bounds, viewport })}px`;
    const position = resolveSelectionToolbarPosition({
      ...selection.placement,
      size: { width: toolbar.offsetWidth, height: toolbar.offsetHeight },
      viewport,
    });
    toolbar.style.left = `${position.x}px`;
    toolbar.style.top = `${position.y}px`;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document selectionchange and keydown to track text selections in the viewport
  useEffect(() => {
    if (!viewport) return;
    const clear = () => setSelection(null);
    const update = () => {
      const nativeSelection = view.getSelection();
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
      const walker = view.document.createTreeWalker(common, NodeFilter.SHOW_TEXT);
      let node = common.nodeType === Node.TEXT_NODE ? common : walker.nextNode();
      let visible = false;
      for (; node && !visible; node = walker.nextNode()) {
        if (!captured.range.intersectsNode(node)) continue;
        if (node.parentElement && getComputedStyle(node.parentElement).userSelect === "none")
          continue;
        const fragment = view.document.createRange();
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
        placement: {
          bounds: viewportRect,
          selection: rect,
          // The message's own edge, so every selection in it shows the actions in one column.
          anchorLeft: captured.source.getBoundingClientRect().left,
        },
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
      const action = toolbar.querySelector<HTMLButtonElement>("button:enabled");
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      action.focus({ preventScroll: true });
    };
    // Tab belongs to the foreground chat; a background timeline only follows its selection.
    if (!backgroundThread) view.document.addEventListener("keydown", focusActions, true);
    view.document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      view.document.removeEventListener("keydown", focusActions, true);
      view.document.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
      actionsRef.current = null;
    };
  }, [backgroundThread, threadRef, view, viewport]);

  if (!selection) return null;
  const tooLong = selection.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
  };
  const cite = () => {
    if (tooLong || !onCite?.(selection.citation, selection.sourceAnchor)) return false;
    view.getSelection()?.removeAllRanges();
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
  const { messageId } = selection.citation;
  const readable = readFromHere?.canRead(messageId) === true;
  const read = () => {
    const { range } = selection.sourceAnchor;
    readFromHere?.read(messageId, range.startContainer, range.startOffset);
    view.getSelection()?.removeAllRanges();
    dismiss();
  };
  const keepQuotation = (action: StairQuoteAction) => {
    if (tooLong) return;
    requestSelection(
      router,
      threadRef,
      quoteSource(),
      selection.citation.text,
      action,
      selection.requestId,
      view,
    );
    dismiss();
  };
  const askInSideChat = () => {
    if (tooLong || !onAskInSideChat) return;
    const quote = createSelectionQuote(threadRef, quoteSource(), selection.citation.text);
    if (quote === null) return;
    const nativeSelection = view.getSelection();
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
        { id: "choose-chat", label: gt`Add to another chat…` },
        { id: "new-chat", label: gt`New Chat` },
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
      aria-label={gt`Selection actions`}
      className="fixed z-50 flex flex-wrap gap-0.5 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
      onPointerDown={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          dismiss();
        }
      }}
    >
      {selection.userMessage ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={tooLong}
          onClick={() => keepQuotation("chat")}
        >
          <QuoteIcon aria-hidden="true" />
          {gt`Add Chat`}
        </Button>
      ) : null}
      {!selection.userMessage && onCite ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={tooLong}
          aria-label={tooLong ? gt`Selection is too long to cite` : gt`Cite selection in composer`}
          onClick={cite}
        >
          <QuoteIcon aria-hidden="true" />
          {tooLong
            ? gt`Shorten selection`
            : gt({ context: "verb, button that quotes the selected text" })`Cite`}
        </Button>
      ) : null}
      {onAskInSideChat ? (
        <Button type="button" size="sm" variant="ghost" disabled={tooLong} onClick={askInSideChat}>
          <MessagesSquareIcon aria-hidden="true" />
          {gt`Ask in side chat`}
        </Button>
      ) : null}
      {readable ? (
        <Button type="button" size="sm" variant="ghost" onClick={read}>
          <Volume2Icon aria-hidden="true" />
          {gt`Read from here`}
        </Button>
      ) : null}
      {note ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={tooLong}
          onClick={() => keepQuotation("note")}
        >
          {note.label}
        </Button>
      ) : null}
      {showChatDestinations || note ? (
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          disabled={tooLong}
          aria-label={gt`More quotation actions`}
          onClick={openQuotationMenu}
        >
          <EllipsisIcon aria-hidden="true" />
        </Button>
      ) : null}
    </div>,
    portalContainer ?? document.body,
  );
}
