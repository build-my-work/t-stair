import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { GitForkIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { FileSurfaceAction } from "~/components/files/fileSurfaceChrome";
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
import { trackRightPanelUserAction } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment, projectMindmapsEnabledAtom } from "~/state/projects";

export function CreateMindmapAction(props: {
  readonly threadRef: ScopedThreadRef;
  readonly cwd: string;
  readonly onOpenFile: (path: string) => void;
}) {
  const gt = useGT();
  const { environmentId } = props.threadRef;
  const [open, setOpen] = useState(false);
  const [path, setPath] = useState("");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const mindmapsEnabled = useAtomValue(projectMindmapsEnabledAtom(environmentId));
  const writePermission = useAtomValue(
    projectEnvironment.createMindmap.permissionAtom(environmentId),
  );
  const canCreate = mindmapsEnabled && writePermission;
  const relativePath = path.trim();
  const valid = /\.drawnix$/i.test(relativePath);
  const create = async () => {
    if (!valid || !canCreate || saving) return;
    const isCurrentPanelAction = trackRightPanelUserAction(props.threadRef);
    setSaving(true);
    const result = await runAtomCommand(appAtomRegistry, projectEnvironment.createMindmap, {
      environmentId,
      input: { cwd: props.cwd, relativePath },
    });
    setSaving(false);
    if (result._tag !== "Success") {
      setFailed(true);
      return;
    }
    setPath("");
    setOpen(false);
    if (isCurrentPanelAction()) props.onOpenFile(result.value.relativePath);
  };
  if (!canCreate) return null;
  return (
    <>
      <FileSurfaceAction label={gt("New mind map")} onPress={() => setOpen(true)}>
        <GitForkIcon className="size-3.5" />
      </FileSurfaceAction>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!saving) setOpen(next);
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              <T>New mind map</T>
            </DialogTitle>
            <DialogDescription>
              <T>Enter a .drawnix path in the current workspace.</T>
            </DialogDescription>
          </DialogHeader>
          <Input
            aria-label={gt("Mind map file path")}
            value={path}
            placeholder="mindmaps/reading.drawnix"
            onChange={(event) => {
              setPath(event.target.value);
              setFailed(false);
            }}
          />
          {failed ? (
            <p className="text-sm text-destructive" role="alert">
              <T>Could not create the mind map. Check the path and make sure the file is new.</T>
            </p>
          ) : null}
          <DialogFooter>
            <Button variant="outline" disabled={saving} onClick={() => setOpen(false)}>
              <T>Cancel</T>
            </Button>
            <Button disabled={saving || !valid} onClick={() => void create()}>
              <T>Create</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
