import { Drawnix } from "@ttsworld/drawnix";
import {
  parseDrawnixDocument,
  type DrawnixDocument,
  type DrawnixEditor,
} from "@ttsworld/drawnix/editor";
import { msg, T } from "gt-react";
import { use, useEffect, useRef, useState } from "react";
import {
  changeFileSaveSession,
  flushPendingFileSave,
  pendingFileSavePreparation,
  type FilePendingListener,
  type FileSaveTarget,
  useFileSaveSession,
} from "~/components/files/fileSaveSessions";
import {
  getOptimisticProjectFileQueryData,
  setProjectFileQueryData,
} from "~/components/files/projectFilesQueryState";
import { toastManager } from "~/components/ui/toast";
import { useStableCallback } from "~/hooks/useStableCallback";
import { m } from "~/i18n/messages";
import "@ttsworld/drawnix/index.css";
import "./drawnixFile.css";

function parse(content: string) {
  try {
    return parseDrawnixDocument(content);
  } catch {
    return null;
  }
}

type CanvasContents = Pick<DrawnixDocument, "elements" | "viewport" | "theme">;

function withCanvasContents(
  document: DrawnixDocument,
  { elements, viewport, theme }: CanvasContents,
): DrawnixDocument {
  return { ...document, elements, viewport, ...(theme === undefined ? {} : { theme }) };
}

type DrawnixFileProps = {
  readonly target: FileSaveTarget;
  readonly contents: string;
  readonly revision?: string | undefined;
  readonly canWrite: boolean;
  readonly onPendingChange: FilePendingListener;
};

export default function DrawnixFile(props: DrawnixFileProps) {
  // An editor reopening this path must see images the previous editor is still staging.
  const [preparing] = useState(() => pendingFileSavePreparation(props.target));
  if (preparing) use(preparing);
  return <DrawnixCanvas {...props} />;
}

function DrawnixCanvas(props: DrawnixFileProps) {
  const editorRef = useRef<{ editor: DrawnixEditor; snapshot: string } | null>(null);
  const preparingRef = useRef<Promise<void> | null>(null);
  const { contents, revision, canWrite } = props;
  const [shown, setShown] = useState(() => ({ contents, revision, document: parse(contents) }));
  const { document } = shown;
  const [viewport] = useState(() => document?.viewport);
  const [pending, setPending] = useState(false);
  const { environmentId, cwd, relativePath } = props.target;
  const onPendingChange = useStableCallback((file: string, waiting: boolean) => {
    setPending(waiting);
    props.onPendingChange(file, waiting);
  });
  const stageDocument = useStableCallback((canvas: CanvasContents) => {
    const current = editorRef.current;
    if (!current || !document) return;
    const next = withCanvasContents(document, canvas);
    const staged = JSON.stringify(next);
    if (staged === current.snapshot) return;
    current.snapshot = staged;
    const optimistic = getOptimisticProjectFileQueryData(environmentId, cwd, relativePath);
    if (staged === (optimistic?.contents ?? contents)) return;
    const baseRevision = contents === shown.contents ? revision : shown.revision;
    setShown({ contents: staged, revision: baseRevision, document: next });
    setProjectFileQueryData(environmentId, cwd, relativePath, staged, baseRevision, shown.contents);
    changeFileSaveSession(props.target, staged);
  });
  const prepareForSave = useStableCallback(() => {
    if (preparingRef.current) return preparingRef.current;
    const current = editorRef.current;
    if (!current) return Promise.resolve();
    preparingRef.current = (async () => {
      try {
        const status = await current.editor.waitForPendingCardImages();
        stageDocument(parseDrawnixDocument(current.editor.serialize()));
        if (status === "timeout") {
          toastManager.add({
            type: "warning",
            title: m(msg("Some card images took too long to process.")),
            description: relativePath,
          });
        }
      } catch {
        toastManager.add({
          type: "error",
          title: m(msg("Could not save file")),
          description: relativePath,
        });
      }
    })().finally(() => {
      preparingRef.current = null;
    });
    return preparingRef.current;
  });
  useFileSaveSession(props.target, onPendingChange, canWrite ? prepareForSave : undefined);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- replacing Drawnix's elements would cancel its in-flight card images
  useEffect(() => {
    if (contents === shown.contents) return;
    let cancelled = false;
    const applyIncoming = async () => {
      const editor = canWrite ? editorRef.current?.editor : undefined;
      let status = await editor?.waitForPendingCardImages();
      while (status === "timeout") {
        if (cancelled) return;
        status = await editor?.waitForPendingCardImages();
      }
      if (cancelled) return;
      // If the batch staged edits, the save queue will merge them with the disk version.
      const optimistic = getOptimisticProjectFileQueryData(environmentId, cwd, relativePath);
      if (optimistic && optimistic.contents !== contents) return;
      setShown((current) =>
        current === shown ? { contents, revision, document: parse(contents) } : current,
      );
    };
    void applyIncoming();
    return () => {
      cancelled = true;
    };
  }, [canWrite, contents, cwd, environmentId, relativePath, revision, shown]);
  if (!document) {
    return (
      <p role="alert" className="p-4 text-sm text-destructive">
        <T>This file is not a valid Drawnix board.</T>
      </p>
    );
  }
  return (
    <div
      className="relative min-h-0 flex-1 overflow-hidden"
      onKeyDownCapture={(event) => {
        if (
          !canWrite ||
          !(event.metaKey || event.ctrlKey) ||
          event.altKey ||
          event.shiftKey ||
          event.nativeEvent.isComposing ||
          event.key.toLowerCase() !== "s"
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        void flushPendingFileSave(props.target);
      }}
    >
      <Drawnix
        value={document.elements}
        {...(viewport ? { viewport } : {})}
        {...(document.theme ? { theme: document.theme } : {})}
        afterInit={(board) => {
          board.options.readonly = !canWrite;
        }}
        onEditorReady={(editor) => {
          editorRef.current = {
            editor,
            snapshot: JSON.stringify(
              withCanvasContents(document, parseDrawnixDocument(editor.serialize())),
            ),
          };
        }}
        onChange={(change) => {
          if (!canWrite || !("operations" in change)) return;
          const { children, viewport, theme } = change;
          stageDocument({ elements: children, viewport, theme });
        }}
      />
      {pending ? (
        <p className="pointer-events-none absolute bottom-3 left-3 rounded-md border bg-background px-2 py-1 text-xs">
          <T>Unsaved changes</T>
        </p>
      ) : null}
    </div>
  );
}
