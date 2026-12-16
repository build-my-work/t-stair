import {
  AuthSettingsWriteScope,
  type NotionNoteDefault,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { NotebookPenIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogAction,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "~/components/ui/dialog";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { NotionPageTree } from "./NotionPageTree";

export function DefaultNotionNoteButton({
  project,
  rootPageId,
  defaultNote,
}: {
  readonly project: ScopedProjectRef;
  readonly rootPageId: string;
  readonly defaultNote: NotionNoteDefault | undefined;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<NotionNoteDefault | null>(null);
  const [pending, setPending] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const canSetDefault = useEnvironmentScope(project.environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const label = defaultNote?.title ?? gt`Choose note page`;

  const save = async () => {
    if (selected === null || pending || !canSetDefault) return;
    setPending(true);
    setSaveFailed(false);
    const result = await updateSettings({
      environmentId: project.environmentId,
      input: {
        patch: {
          setProjectNotionNoteDefault: { projectId: project.projectId, note: selected },
        },
      },
    });
    setPending(false);
    if (result._tag === "Failure") {
      setSaveFailed(true);
      return;
    }
    setOpen(false);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next, details) => {
        if (pending) {
          details.cancel();
          return;
        }
        if (next) {
          setSelected(null);
          setSaveFailed(false);
        }
        setOpen(next);
      }}
    >
      <SharedTooltipTrigger
        render={
          <DialogTrigger
            disabled={!canSetDefault}
            render={
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="max-w-36 min-w-0 shrink"
              />
            }
          />
        }
        label={label}
      >
        <NotebookPenIcon aria-hidden="true" />
        <span className="truncate">{label}</span>
      </SharedTooltipTrigger>
      <DialogPopup showCloseButton={!pending}>
        <DialogHeader>
          <DialogTitle>
            <T>Default Notion note</T>
          </DialogTitle>
          <DialogDescription>
            <T>Choose a Notion page in this project.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <NotionPageTree
            project={project}
            rootPageId={rootPageId}
            selected={(selected ?? defaultNote)?.path.at(-1)}
            disabled={pending}
            expandSingleRootChild
            onSelect={(path, page) => {
              setSelected({ rootPageId, path, title: page.title });
              setSaveFailed(false);
            }}
            onReload={() => setSelected(null)}
          />
          {saveFailed ? (
            <p role="alert" className="text-sm text-destructive">
              <T>Could not save the default note.</T>
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" disabled={pending} />}>
            <T>Cancel</T>
          </DialogClose>
          <DialogAction
            type="button"
            disabled={selected === null || pending || !canSetDefault}
            onClick={() => void save()}
          >
            <T>Save</T>
          </DialogAction>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
