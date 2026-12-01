import { useAtomValue } from "@effect/atom-react";
import { useRouter } from "@tanstack/react-router";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  STAIR_HIGHLIGHT_TEXT_LIMIT,
  StairReaderError,
  type StairBook,
  type StairBookLocator,
  type StairBookProgress,
  type StairHighlight,
  type StairReaderMutation,
  type StairReaderState,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { msg, T, useGT } from "gt-react";
import { escapeMarkdownText } from "@t3tools/shared/assistantCitations";
import {
  createContext,
  use,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Button } from "~/components/ui/button";
import { FileSurfaceLoading } from "~/components/files/fileSurfaceChrome";
import { toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useRightPanelStore, type BookQuotation } from "~/rightPanelStore";
import { projectEnvironment } from "~/state/projects";
import { randomUUID } from "~/lib/utils";
import { requestSelection } from "./selection";
import { QuoteActions } from "./QuoteActions";
import type { QuoteAction } from "./selection";
import type { ReadingSelection } from "./readingRange";

const EMPTY_READING_STATE: StairReaderState = { progress: null, highlights: [] };
const isReaderError = Schema.is(StairReaderError);

export interface BookSelection {
  readonly requestId: string;
  readonly text: string;
  readonly locator: StairBookLocator;
}

interface ReadingContext {
  readonly book: StairBook;
  readonly state: StairReaderState;
  readonly canWrite: boolean;
  readonly saveProgress: (progress: StairBookProgress) => void;
  readonly update: (change: StairReaderMutation["change"]) => Promise<void>;
  readonly reveal: (ReadingSelection & { readonly locator: StairBookLocator }) | null;
}

const BookReadingContext = createContext<ReadingContext | null>(null);

export function useBookReading(): ReadingContext | null {
  return use(BookReadingContext);
}

export function StairReader({
  book,
  children,
  quotation,
}: {
  book: StairBook;
  children: ReactNode;
  quotation?: BookQuotation | undefined;
}) {
  const props = { environmentId: book.environmentId, input: book };
  const result = useAtomValue(projectEnvironment.readBook(props));
  const canWrite =
    useAtomValue(projectEnvironment.updateBook.permissionAtom(book.environmentId)) &&
    result._tag === "Success";
  const { environmentId, threadId, projectId, workspaceRoot, revision } = book;
  const belongsToWorkspace = (source: BookQuotation | undefined) =>
    source?.projectId === projectId && source.workspaceRoot === workspaceRoot;
  const applicable =
    belongsToWorkspace(quotation) && quotation?.revision === revision ? quotation : undefined;
  const [openedQuotation, setOpenedQuotation] = useState(applicable);
  if (quotation && openedQuotation !== applicable) setOpenedQuotation(applicable);
  const reveal =
    belongsToWorkspace(openedQuotation) && openedQuotation?.revision === revision
      ? openedQuotation
      : undefined;
  const workspaceMatches = belongsToWorkspace(quotation);
  const readFailed = result._tag === "Failure";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Notify once when the active book's saved state fails to load.
  useEffect(() => {
    if (readFailed)
      toastManager.add({ type: "error", title: m(msg("The reading state could not be loaded.")) });
  }, [readFailed]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Consume the navigation request after the reader has retained it.
  useEffect(() => {
    if (
      !quotation ||
      !useRightPanelStore.getState().settleFileQuotation({ environmentId, threadId }, quotation.id)
    )
      return;
    if (!workspaceMatches) {
      toastManager.add({ type: "error", title: m(msg("This file is unavailable.")) });
    } else if (!applicable) {
      toastManager.add({
        type: "warning",
        title: m(msg("The source file has changed.")),
        description: m(msg("The selected text is still saved in your citation.")),
      });
    }
  }, [applicable, environmentId, quotation, threadId, workspaceMatches]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<StairBookProgress | null>(null);
  const progressSaveFailed = useRef(false);
  const update = async (change: StairReaderMutation["change"]) => {
    const response = await runAtomCommand(appAtomRegistry, projectEnvironment.updateBook, {
      environmentId: book.environmentId,
      input: { book, change },
    });
    const saved = response._tag === "Success";
    if (change.kind === "progress") {
      const alreadyReported = progressSaveFailed.current;
      progressSaveFailed.current = !saved;
      if (alreadyReported) return;
    }
    if (saved) return;
    const error =
      response._tag === "Failure"
        ? Option.getOrUndefined(Cause.findErrorOption(response.cause))
        : undefined;
    const title =
      isReaderError(error) && error.failure === "limit"
        ? m(msg("Remove a highlight before adding another."))
        : m(msg("The reading state could not be saved."));
    toastManager.add({ type: "error", title });
  };
  const flushProgress = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    const progress = pending.current;
    pending.current = null;
    if (progress !== null) void update({ kind: "progress", progress });
  };
  const flushOnClose = useEffectEvent(flushProgress);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Save the last pending viewport position when its file is closed.
  useEffect(() => () => flushOnClose(), []);
  if (result._tag === "Initial") return <FileSurfaceLoading />;
  return (
    <BookReadingContext
      key={reveal?.id ?? book.revision}
      value={{
        book,
        state: AsyncResult.getOrElse(result, () => EMPTY_READING_STATE),
        canWrite,
        reveal: reveal ?? null,
        saveProgress: (progress) => {
          if (!canWrite) return;
          pending.current = progress;
          if (timer.current !== null) clearTimeout(timer.current);
          timer.current = setTimeout(flushProgress, 500);
        },
        update,
      }}
    >
      {children}
    </BookReadingContext>
  );
}

function highlightLabel(highlight: StairHighlight): string {
  return highlight.locator.kind === "pdf" ? highlight.locator.pageLabel : highlight.locator.title;
}

function downloadHighlights(book: StairBook, highlights: ReadonlyArray<StairHighlight>) {
  const groups = new Map<number, [StairHighlight, ...StairHighlight[]]>();
  for (const entry of highlights) {
    const index = entry.locator.kind === "pdf" ? entry.locator.page : entry.locator.chapter;
    const group = groups.get(index);
    if (group) group.push(entry);
    else groups.set(index, [entry]);
  }
  const content =
    [...groups.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, entries]) => {
        const title = escapeMarkdownText(highlightLabel(entries[0]).replace(/[\r\n]/g, " "));
        const blocks = entries
          .sort((left, right) => left.locator.start - right.locator.start)
          .map(({ text }) =>
            text
              .split(/\r\n?|\n/)
              .map((line) => `> ${escapeMarkdownText(line)}`)
              .join("\n"),
          );
        return [`## ${title}`, ...blocks].join("\n\n");
      })
      .join("\n\n") + "\n";
  const url = URL.createObjectURL(new Blob([content], { type: "text/markdown;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `${book.relativePath.split("/").at(-1) ?? "book"}.highlights.md`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function BookReadingActions(props: {
  readonly selection: BookSelection | null;
  readonly onReveal: (entry: StairHighlight) => void;
}) {
  const router = useRouter();
  const reading = useBookReading();
  const gt = useGT();
  const [showList, setShowList] = useState(false);
  if (!reading) return null;
  const { book, state } = reading;
  const selection = props.selection;
  const thread = { environmentId: book.environmentId, threadId: book.threadId };
  const selectedTextAction = (action: QuoteAction) => {
    if (!selection) return;
    requestSelection(
      router,
      thread,
      {
        kind: "file",
        root: book.root,
        workspaceRoot: book.workspaceRoot,
        revision: book.revision,
        threadId: book.threadId,
        relativePath: book.relativePath,
        locator: selection.locator,
      },
      selection.text,
      action,
      selection.requestId,
    );
  };
  return (
    <div className="grid shrink-0 gap-1 border-b border-border/60 px-3 py-1">
      <div className="flex flex-wrap items-center gap-1">
        {selection ? (
          <>
            <QuoteActions thread={thread} onAction={selectedTextAction} />
            {reading.canWrite ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  void reading.update({
                    kind: "highlight",
                    highlight: {
                      id: randomUUID(),
                      text: selection.text.slice(0, STAIR_HIGHLIGHT_TEXT_LIMIT),
                      locator: selection.locator,
                    },
                  })
                }
              >
                <T>Highlight</T>
              </Button>
            ) : null}
          </>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={showList}
          onClick={() => setShowList(!showList)}
        >
          <T>Highlights</T>
        </Button>
        {state.highlights.length > 0 ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => downloadHighlights(book, state.highlights)}
          >
            <T>Export Markdown</T>
          </Button>
        ) : null}
      </div>
      {showList ? (
        <ul className="grid max-h-48 gap-1 overflow-y-auto" aria-label={gt("Highlights")}>
          {state.highlights.map((entry) => (
            <li className="flex items-start gap-2" key={entry.id}>
              <button
                type="button"
                className="min-w-0 flex-1 truncate text-left text-xs"
                onClick={() => props.onReveal(entry)}
              >
                {highlightLabel(entry)} · {entry.text}
              </button>
              {reading.canWrite ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => void reading.update({ kind: "remove", id: entry.id })}
                >
                  <T>Remove</T>
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
