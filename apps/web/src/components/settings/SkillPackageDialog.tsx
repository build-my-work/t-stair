import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type {
  EnvironmentId,
  SkillInstallTarget,
  SkillManagedInstallation,
  SkillPreview,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { T, Var, msg, useMessages } from "gt-react";
import { useState } from "react";

import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { skillCommands } from "../../state/skillMarketplace";
import { useAtomCommand } from "../../state/use-atom-command";

type TargetProps = {
  readonly environmentId: EnvironmentId;
  readonly target: SkillInstallTarget;
  readonly agent: string;
  readonly onClose: () => void;
  readonly onChange: () => void;
};

export function SkillPackageDialog(
  props: TargetProps & { readonly preview: SkillPreview; readonly affected: string },
) {
  const m = useMessages();
  const [selected, setSelected] = useState(
    () =>
      new Set(
        props.preview.candidates.length === 1
          ? props.preview.candidates.map((entry) => entry.slug)
          : [],
      ),
  );
  const [replace, setReplace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const install = useAtomCommand(skillCommands.install, { reportFailure: false });
  const input = { target: props.target, token: props.preview.token, slugs: [...selected], replace };
  const allowed = useAtomValue(skillCommands.install.permissionAtom(props.environmentId, input));
  const replacing = props.preview.candidates.some(
    (entry) => selected.has(entry.slug) && entry.replaces,
  );
  const canConfirm = allowed && !busy && selected.size > 0 && (!replacing || replace);

  async function confirm() {
    if (!canConfirm) return;
    setBusy(true);
    setError("");
    const result = await install({ environmentId: props.environmentId, input });
    setBusy(false);
    if (result._tag === "Success") {
      props.onChange();
      props.onClose();
    } else if (result._tag === "Failure") {
      setError(
        errorDisplayMessage(
          Option.getOrUndefined(Cause.findErrorOption(result.cause)) ?? result.cause,
          m,
        ) ?? m(msg("An error occurred.")),
      );
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) props.onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <T>
              Install skills for <Var>{props.agent}</Var>
            </T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Install into <Var>{props.preview.directory}</Var>
            </T>
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-[52vh] space-y-3 overflow-y-auto p-4 pt-0">
          {props.affected ? (
            <p className="text-sm text-muted-foreground">
              <T>
                Shared with <Var>{props.affected}</Var>.
              </T>
            </p>
          ) : null}
          {props.preview.sourceUrl ? (
            <p className="break-all text-xs text-muted-foreground">
              {props.preview.sourceUrl} {props.preview.revision?.slice(0, 12)}
            </p>
          ) : null}
          {props.preview.candidates.map((entry) => (
            <div key={entry.slug} className="space-y-2 rounded-md border p-3">
              <label className="flex items-start gap-2">
                <Checkbox
                  checked={selected.has(entry.slug)}
                  disabled={busy}
                  onCheckedChange={(checked) => {
                    setSelected((current) => {
                      const next = new Set(current);
                      if (checked) next.add(entry.slug);
                      else next.delete(entry.slug);
                      return next;
                    });
                  }}
                />
                <span className="min-w-0">
                  <span className="block text-sm font-medium">{entry.name}</span>
                  <span className="block wrap-anywhere text-xs text-muted-foreground">
                    {entry.description}
                  </span>
                </span>
              </label>
              {entry.modified ? (
                <p className="text-xs text-destructive">
                  <T>The installed skill has local changes.</T>
                </p>
              ) : null}
              <details className="text-sm">
                <summary className="cursor-pointer">
                  <T>Preview package</T>
                </summary>
                <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap wrap-anywhere text-xs">
                  {entry.markdown}
                </pre>
                <details className="mt-2">
                  <summary className="cursor-pointer">
                    <T>Package files</T>
                  </summary>
                  <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
                    {entry.files.map((file) => (
                      <li key={file} className="wrap-anywhere">
                        {file}
                      </li>
                    ))}
                  </ul>
                </details>
              </details>
            </div>
          ))}
          {replacing ? (
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={replace} onCheckedChange={setReplace} disabled={busy} />
              <T>Replace the selected existing skills and discard any local changes.</T>
            </label>
          ) : null}
          {error ? (
            <p role="alert" className="wrap-anywhere text-sm text-destructive">
              {error}
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={props.onClose}>
            <T>Cancel</T>
          </Button>
          <Button disabled={!canConfirm} onClick={() => void confirm()}>
            {busy ? <T>Installing…</T> : <T>Install</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function SkillUninstallDialog(
  props: TargetProps & {
    readonly directory: string;
    readonly installation: SkillManagedInstallation;
    readonly affected: string;
  },
) {
  const m = useMessages();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [modified, setModified] = useState(false);
  const uninstall = useAtomCommand(skillCommands.uninstall, { reportFailure: false });
  const input = {
    target: props.target,
    slug: props.installation.slug,
    directory: props.directory,
    contentHash: props.installation.contentHash,
    discardChanges: modified,
  };
  const allowed = useAtomValue(skillCommands.uninstall.permissionAtom(props.environmentId, input));

  async function confirm() {
    if (!allowed || busy) return;
    setBusy(true);
    setError("");
    const result = await uninstall({ environmentId: props.environmentId, input });
    setBusy(false);
    if (result._tag === "Success") {
      props.onChange();
      props.onClose();
    } else if (result._tag === "Failure") {
      const failure = Option.getOrUndefined(Cause.findErrorOption(result.cause));
      if (failure?._tag === "SkillMarketplaceError" && failure.code === "modified") {
        setModified(true);
      } else {
        setError(errorDisplayMessage(failure ?? result.cause, m) ?? m(msg("An error occurred.")));
      }
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) props.onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>
              Uninstall <Var>{props.installation.name}</Var>?
            </T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Remove the skill at <Var>{props.installation.path}</Var>.
            </T>
          </DialogDescription>
        </DialogHeader>
        {props.affected || modified || error ? (
          <div className="space-y-2 px-4 pb-4 text-sm">
            {props.affected ? (
              <p className="text-muted-foreground">
                <T>
                  Shared with <Var>{props.affected}</Var>.
                </T>
              </p>
            ) : null}
            {modified ? (
              <p role="alert" className="text-destructive">
                <T>This skill has local changes. Uninstalling will discard those changes.</T>
              </p>
            ) : null}
            {error ? (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            ) : null}
          </div>
        ) : null}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={props.onClose}>
            <T>Cancel</T>
          </Button>
          <Button variant="destructive" disabled={busy || !allowed} onClick={() => void confirm()}>
            {busy ? <T>Uninstalling…</T> : <T>Uninstall</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
