import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";
import type { ScopedProjectRef } from "@t3tools/contracts";

import { useComposerDraftStore } from "~/composerDraftStore";
import { useProjectFilePickerQuery } from "~/components/files/projectFilesQueryState";
import { ThreadLinkPicker } from "~/components/ThreadLinkPicker";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { environmentProjects, projectNoteAppendAllowedAtom } from "~/state/projects";

import {
  addQuoteToComposer,
  appendSelectionNote,
  isNoteAction,
  offerSelectionRetry,
  preferredNote,
  useStairSelection,
} from "./selection";
import { NotionNoteTarget } from "./NotionNoteTarget";

type Request = NonNullable<ReturnType<typeof useStairSelection.getState>["request"]>;
type TargetProps = {
  readonly request: Request;
  readonly project: ScopedProjectRef;
  readonly pending: boolean;
  readonly setPending: (pending: boolean) => void;
};

function closeSelection(request: Request): boolean {
  if (useStairSelection.getState().request !== request) return false;
  useStairSelection.setState({ request: null });
  return true;
}

function cancelNote(request: Request): void {
  if (closeSelection(request)) offerSelectionRetry(request);
}

function NoteTarget(props: TargetProps & { readonly cwd: string }) {
  const gt = useGT();
  const suggestionsId = useId();
  const [path, setPath] = useState(() => preferredNote(props.request));
  const [error, setError] = useState<string | null>(null);
  const canAppend = useAtomValue(projectNoteAppendAllowedAtom(props.project.environmentId));
  const matches = useProjectFilePickerQuery(props.project.environmentId, props.cwd, path, 15);
  const markdownPath = path.trim();
  const valid = /\.(md|markdown)$/i.test(markdownPath);
  const save = async (create: boolean) => {
    if (props.pending || !valid || !canAppend) return;
    props.setPending(true);
    const failure = await appendSelectionNote(props.request, markdownPath, create);
    props.setPending(false);
    if (failure) setError(failure);
    else closeSelection(props.request);
  };
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Add Note</T>
        </DialogTitle>
        <DialogDescription>
          <T>Choose a Markdown file in this project.</T>
        </DialogDescription>
      </DialogHeader>
      <Input
        aria-label={gt`Project Markdown file`}
        list={suggestionsId}
        disabled={props.pending}
        value={path}
        placeholder="notes.md"
        onChange={(event) => setPath(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") void save(false);
        }}
      />
      <datalist id={suggestionsId}>
        {matches.entries
          .filter((entry) => /\.(md|markdown)$/i.test(entry.path))
          .map((entry) => (
            <option key={entry.path} value={entry.path} />
          ))}
      </datalist>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <DialogFooter>
        <Button
          variant="outline"
          disabled={props.pending}
          onClick={() => cancelNote(props.request)}
        >
          <T>Cancel</T>
        </Button>
        <Button
          variant="outline"
          disabled={!valid || props.pending || !canAppend}
          onClick={() => void save(true)}
        >
          <T>Create note</T>
        </Button>
        <Button disabled={!valid || props.pending || !canAppend} onClick={() => void save(false)}>
          <T>Add Note</T>
        </Button>
      </DialogFooter>
    </>
  );
}

function ChatTarget(props: TargetProps) {
  const handleNewThread = useNewThreadHandler();
  const [failed, setFailed] = useState(false);
  const finish = (threadId: Request["thread"]["threadId"]) => {
    if (useStairSelection.getState().request !== props.request) return;
    if (
      addQuoteToComposer(
        { environmentId: props.project.environmentId, threadId },
        props.request.quote,
      )
    ) {
      closeSelection(props.request);
    } else {
      setFailed(true);
    }
  };
  const createThread = async () => {
    if (props.pending) return;
    props.setPending(true);
    const target = await handleNewThread(props.project).catch(() => null);
    props.setPending(false);
    if (target && useComposerDraftStore.getState().getDraftSession(target.draftId)) {
      finish(target.threadId);
    } else {
      setFailed(true);
    }
  };
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {props.request.action === "new-chat" ? <T>New Chat</T> : <T>Add Chat</T>}
        </DialogTitle>
        <DialogDescription>
          <T>Add this quotation to a conversation in the same project.</T>
        </DialogDescription>
      </DialogHeader>
      {props.request.action === "choose-chat" ? (
        <ThreadLinkPicker
          environmentId={props.project.environmentId}
          projectId={props.project.projectId}
          pending={props.pending}
          onSelect={finish}
        />
      ) : null}
      {failed ? (
        <p role="alert" className="text-sm text-destructive">
          <T>Could not attach this quotation.</T>
        </p>
      ) : null}
      <DialogFooter>
        <Button
          variant="outline"
          disabled={props.pending}
          onClick={() => closeSelection(props.request)}
        >
          <T>Cancel</T>
        </Button>
        <Button disabled={props.pending} onClick={() => void createThread()}>
          <T>New Chat</T>
        </Button>
      </DialogFooter>
    </>
  );
}

function OpenSelectionDialog({ request }: { request: Request }) {
  const [pending, setPending] = useState(false);
  const ref = { environmentId: request.quote.environmentId, projectId: request.quote.projectId };
  const project = useAtomValue(environmentProjects.projectAtom(ref));
  const note = isNoteAction(request.action);
  if (!project) return null;
  const targetProps = { request, project: ref, pending, setPending };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (open || pending) return;
        if (note) cancelNote(request);
        else closeSelection(request);
      }}
    >
      <DialogPopup>
        {request.notion ? (
          <NotionNoteTarget
            {...targetProps}
            rootPageId={request.notion.rootPageId}
            onClose={() => closeSelection(request)}
            onCancel={() => cancelNote(request)}
          />
        ) : note ? (
          <NoteTarget {...targetProps} cwd={project.workspaceRoot} />
        ) : (
          <ChatTarget {...targetProps} />
        )}
      </DialogPopup>
    </Dialog>
  );
}

export function StairSelectionDialog() {
  const request = useStairSelection((state) => state.request);
  return request ? <OpenSelectionDialog key={request.id} request={request} /> : null;
}
