import type { ProjectNotionChildPage, ScopedProjectRef } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";
import { notionNoteError } from "./selection";

type TreeProps = {
  readonly project: ScopedProjectRef;
  readonly rootPageId: string;
  readonly path: ReadonlyArray<string>;
  readonly selected: string | undefined;
  readonly disabled: boolean;
  readonly expandSingleRootChild?: boolean;
  readonly onSelect: (path: ReadonlyArray<string>, page: ProjectNotionChildPage) => void;
  readonly reload: () => void;
};

function PageRow(
  props: TreeProps & { readonly page: ProjectNotionChildPage; readonly defaultExpanded: boolean },
) {
  const [expanded, setExpanded] = useState(props.defaultExpanded);
  const gt = useGT();
  const isSelected = props.selected === props.page.id;
  return (
    <li>
      <div
        className={cn(
          "flex items-center gap-1 rounded-md",
          isSelected && "bg-primary/20 ring-1 ring-inset ring-primary/50",
        )}
      >
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          disabled={props.disabled}
          aria-expanded={expanded}
          aria-label={
            expanded
              ? gt`Collapse ${{ title: props.page.title }}`
              : gt`Expand ${{ title: props.page.title }}`
          }
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? <ChevronDownIcon /> : <ChevronRightIcon />}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-pressed={isSelected}
          disabled={props.disabled}
          className="min-w-0 flex-1 justify-between"
          onClick={() => props.onSelect(props.path, props.page)}
        >
          <span className="truncate">{props.page.title}</span>
          {isSelected ? <CheckIcon aria-hidden="true" className="text-primary" /> : null}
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
  const isRoot = props.path.length === 0;
  return (
    <div className={isRoot ? undefined : "ml-4 border-l pl-2"}>
      {isRoot ? <p className="px-2 text-sm font-medium">{page.title}</p> : null}
      {children.length === 0 ? (
        <p className="px-2 text-sm text-muted-foreground">
          <T>No child pages</T>
        </p>
      ) : (
        <ul>
          {children.map((child) => (
            <PageRow
              key={child.id}
              {...props}
              page={child}
              path={[...props.path, child.id]}
              defaultExpanded={
                isRoot && props.expandSingleRootChild === true && children.length === 1
              }
            />
          ))}
        </ul>
      )}
    </div>
  );
}

export function NotionPageTree({
  children,
  onReload,
  ...props
}: Omit<TreeProps, "path" | "reload"> & {
  readonly children?: ReactNode;
  readonly onReload: () => void;
}) {
  const [revision, setRevision] = useState(0);
  return (
    <div className="grid max-h-64 gap-2 overflow-y-auto rounded-md border p-2">
      {children}
      <PageBranch
        key={revision}
        {...props}
        path={[]}
        reload={() => {
          onReload();
          setRevision((revision) => revision + 1);
        }}
      />
    </div>
  );
}
