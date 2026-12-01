import { useAtomValue } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  type ProjectNotionChildPage,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { projectEnvironment } from "~/state/projects";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  notionNoteError,
  offerNoteRetry,
  saveSelectionNotionNote,
  type SelectionRequest,
} from "./selection";

type TreeProps = {
  readonly project: ScopedProjectRef;
  readonly rootPageId: string;
  readonly path: ReadonlyArray<string>;
  readonly selected: string | undefined;
  readonly disabled: boolean;
  readonly onSelect: (path: ReadonlyArray<string>) => void;
  readonly reload: () => void;
};

const rootPath: ReadonlyArray<string> = [];

function PageRow(props: TreeProps & { readonly page: ProjectNotionChildPage }) {
  const [expanded, setExpanded] = useState(false);
  const gt = useGT();
  const isSelected = props.selected === props.page.id;
  return (
    <li>
      <div className="flex items-center gap-1">
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          disabled={props.disabled}
          aria-expanded={expanded}
          aria-label={
            expanded
              ? gt("Collapse {title}", { title: props.page.title })
              : gt("Expand {title}", { title: props.page.title })
          }
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? <ChevronDownIcon /> : <ChevronRightIcon />}
        </Button>
        <Button
          type="button"
          size="sm"
          variant={isSelected ? "secondary" : "ghost"}
          aria-pressed={isSelected}
          disabled={props.disabled}
          onClick={() => props.onSelect(props.path)}
        >
          {props.page.title}
        </Button>
      </div>
      {expanded ? <PageBranch {...props} browseProof={props.page.browseProof} /> : null}
    </li>
  );
}

function PageBranch(
  props: TreeProps & { readonly browseProof?: ProjectNotionChildPage["browseProof"] },
) {
  const resolve = useMessages();
  const load = useAtomCommand(projectEnvironment.notionChildren, { reportFailure: false });
  const [response, setResponse] = useState<{
    readonly attempt: number;
    readonly result: Awaited<ReturnType<typeof load>>;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const { environmentId, projectId } = props.project;
  const { rootPageId, browseProof } = props;
  const path = props.path.join("/");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- expanding this branch loads its children from the project's Notion connection
  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      void load({
        environmentId,
        input: {
          projectId,
          rootPageId,
          path: path === "" ? [] : path.split("/"),
          ...(browseProof === undefined ? {} : { browseProof }),
        },
      }).then((result) => {
        if (active) setResponse({ attempt, result });
      });
    });
    return () => {
      active = false;
    };
  }, [load, environmentId, projectId, rootPageId, path, browseProof, attempt]);
  const result = response?.attempt === attempt ? response.result : null;
  if (result?._tag === "Failure") {
    const error = Option.getOrUndefined(Cause.findErrorOption(result.cause));
    const reload =
      error?._tag === "ProjectNotionNoteError" &&
      (error.reason === "browse-expired" ||
        (error.reason === "connection" && browseProof !== undefined));
    return (
      <div className="flex flex-wrap items-center gap-2">
        <p role="alert" className="text-sm text-destructive">
          {notionNoteError(error, resolve)}
        </p>
        <Button
          size="sm"
          variant="outline"
          onClick={reload ? props.reload : () => setAttempt(attempt + 1)}
        >
          {reload ? <T>Reload</T> : <T>Retry</T>}
        </Button>
      </div>
    );
  }
  if (result?._tag !== "Success") {
    return (
      <p className="text-sm text-muted-foreground">
        <T>Loading Notion pages…</T>
      </p>
    );
  }
  const { page, children } = result.value;
  return (
    <div className={props.path.length === 0 ? undefined : "ml-4 border-l pl-2"}>
      {props.path.length === 0 ? <p className="px-2 text-sm font-medium">{page.title}</p> : null}
      {children.length === 0 ? (
        <p className="px-2 text-sm text-muted-foreground">
          <T>No child pages</T>
        </p>
      ) : (
        <ul>
          {children.map((child) => (
            <PageRow key={child.id} {...props} page={child} path={[...props.path, child.id]} />
          ))}
        </ul>
      )}
    </div>
  );
}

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
  const [treeRevision, setTreeRevision] = useState(0);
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
    if (issue !== null) offerNoteRetry(props.request, issue);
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
      <div className="grid max-h-64 gap-2 overflow-y-auto rounded-md border p-2">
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
        <PageBranch
          key={treeRevision}
          project={props.project}
          rootPageId={props.rootPageId}
          path={rootPath}
          selected={selectedPath.at(-1)}
          disabled={props.pending}
          onSelect={setSelectedPath}
          reload={() => {
            setSelectedPath(rootPath);
            setTreeRevision((revision) => revision + 1);
          }}
        />
      </div>
      {create ? (
        <Input
          aria-label={gt("Notion note title")}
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
