import { useAtomValue } from "@effect/atom-react";
import { AuthSettingsWriteScope, type ScopedProjectRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { projectEnvironment } from "~/state/projects";
import { useEnvironmentScope } from "~/state/session";
import { NotionPageTree } from "./NotionPageTree";
import { offerSelectionRetry, saveSelectionNotionNote, type SelectionRequest } from "./selection";

const rootPath: ReadonlyArray<string> = [];

export function NotionNoteTarget(props: {
  readonly project: ScopedProjectRef;
  readonly request: SelectionRequest;
  readonly rootPageId: string;
  readonly pending: boolean;
  readonly setPending: (value: boolean) => void;
  readonly onCancel: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [selectedPath, setSelectedPath] = useState(rootPath);
  const [create, setCreate] = useState(props.request.action === "new-note");
  const [title, setTitle] = useState("");
  const [makeDefault, setMakeDefault] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const allowed = useAtomValue(
    projectEnvironment.saveNotionNote.permissionAtom(props.project.environmentId),
  );
  const canSetDefault = useEnvironmentScope(props.project.environmentId, AuthSettingsWriteScope);
  const rootSelected = selectedPath.length === 0;
  const noteTitle = title.trim();
  const canSave = allowed && !props.pending && (create ? noteTitle !== "" : !rootSelected);

  const save = async () => {
    if (!canSave) return;
    props.setPending(true);
    setError(null);
    const issue = await saveSelectionNotionNote(props.request, {
      rootPageId: props.rootPageId,
      path: selectedPath,
      ...(create ? { newTitle: noteTitle } : {}),
      makeDefault: canSetDefault && makeDefault,
    });
    props.setPending(false);
    if (typeof issue === "string") {
      setError(issue);
      return;
    }
    props.onClose();
    if (issue !== null) offerSelectionRetry(props.request, issue);
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{create ? <T>New Notion page</T> : <T>Add Note</T>}</DialogTitle>
        <DialogDescription>
          {create ? (
            <T>Choose the parent page for your new note.</T>
          ) : (
            <T>Choose a Notion page in this project.</T>
          )}
        </DialogDescription>
      </DialogHeader>
      <NotionPageTree
        project={props.project}
        rootPageId={props.rootPageId}
        selected={selectedPath.at(-1)}
        disabled={props.pending}
        onSelect={setSelectedPath}
        onReload={() => setSelectedPath(rootPath)}
      >
        {create ? (
          <Button
            type="button"
            size="sm"
            variant={rootSelected ? "secondary" : "ghost"}
            aria-pressed={rootSelected}
            disabled={props.pending}
            onClick={() => setSelectedPath(rootPath)}
          >
            <T>Use project root</T>
          </Button>
        ) : null}
      </NotionPageTree>
      {create ? (
        <Input
          aria-label={gt`Notion note title`}
          value={title}
          maxLength={200}
          disabled={props.pending}
          onChange={(event) => setTitle(event.target.value)}
        />
      ) : null}
      {canSetDefault ? (
        <label className="flex items-center gap-2 text-sm">
          <Checkbox
            checked={makeDefault}
            onCheckedChange={setMakeDefault}
            disabled={props.pending}
          />
          <T>Set as this project's default note</T>
        </label>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <DialogFooter>
        <Button variant="outline" disabled={props.pending} onClick={props.onCancel}>
          <T>Cancel</T>
        </Button>
        <Button variant="outline" disabled={props.pending} onClick={() => setCreate(!create)}>
          {create ? <T>Choose existing page</T> : <T>New Notion page</T>}
        </Button>
        <Button disabled={!canSave} onClick={() => void save()}>
          {create ? <T>Create note</T> : <T>Add Note</T>}
        </Button>
      </DialogFooter>
    </>
  );
}
