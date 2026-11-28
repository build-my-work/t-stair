import { Drawnix } from "@ttsworld/drawnix";
import { parseDrawnixDocument } from "@ttsworld/drawnix/editor";
import { T } from "gt-react";
import { useState } from "react";
import {
  changeFileSaveSession,
  type FilePendingListener,
  type FileSaveTarget,
  useFileSaveSession,
} from "~/components/files/fileSaveSessions";
import { setProjectFileQueryData } from "~/components/files/projectFilesQueryState";
import { useStableCallback } from "~/hooks/useStableCallback";
import "@ttsworld/drawnix/index.css";

function parse(content: string) {
  try {
    return parseDrawnixDocument(content);
  } catch {
    return null;
  }
}

export default function DrawnixFile(props: {
  readonly target: FileSaveTarget;
  readonly contents: string;
  readonly revision?: string | undefined;
  readonly canWrite: boolean;
  readonly onPendingChange: FilePendingListener;
}) {
  const saved = parse(props.contents);
  const [local, setLocal] = useState<{
    contents: string;
    document: NonNullable<typeof saved>;
  } | null>(null);
  const document = local?.contents === props.contents ? local.document : saved;
  const [viewport] = useState(() => saved?.viewport);
  const [pending, setPending] = useState(false);
  const { environmentId, cwd, relativePath } = props.target;
  const onPendingChange = useStableCallback((file: string, waiting: boolean) => {
    setPending(waiting);
    props.onPendingChange(file, waiting);
  });
  useFileSaveSession(props.target, onPendingChange);
  if (!document) {
    return (
      <p role="alert" className="p-4 text-sm text-destructive">
        <T>This file is not a valid Drawnix board.</T>
      </p>
    );
  }
  return (
    <div className="relative min-h-0 flex-1 overflow-hidden">
      <Drawnix
        key={props.canWrite ? "write" : "read"}
        value={document.elements}
        {...(viewport ? { viewport } : {})}
        {...(document.theme ? { theme: document.theme } : {})}
        afterInit={(board) => {
          board.options.readonly = !props.canWrite;
        }}
        onChange={(change) => {
          if (!props.canWrite || !("operations" in change)) return;
          const { children, viewport, theme } = change;
          const next = { ...document, elements: children, viewport, theme };
          const contents = JSON.stringify(next);
          if (contents === props.contents) return;
          setLocal({ contents, document: next });
          setProjectFileQueryData(
            environmentId,
            cwd,
            relativePath,
            contents,
            props.revision,
            props.contents,
          );
          changeFileSaveSession(props.target, contents);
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
