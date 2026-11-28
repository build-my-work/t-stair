import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { EllipsisIcon } from "lucide-react";
import type { Ref } from "react";

import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { projectNoteAppendAllowedAtom } from "~/state/projects";
import type { QuoteAction } from "./selection";

export function QuoteActions({
  environmentId,
  onAction,
  menuPopupRef,
}: {
  environmentId: EnvironmentId;
  onAction: (action: QuoteAction) => void;
  menuPopupRef?: Ref<HTMLDivElement>;
}) {
  const gt = useGT();
  const canAppend = useAtomValue(projectNoteAppendAllowedAtom(environmentId));
  return (
    <>
      <Button size="sm" variant="ghost" onClick={() => onAction("chat")}>
        <T>Add Chat</T>
      </Button>
      {canAppend ? (
        <Button size="sm" variant="ghost" onClick={() => onAction("note")}>
          <T>Add Note</T>
        </Button>
      ) : null}
      <Menu>
        <MenuTrigger
          render={
            <Button size="icon-sm" variant="ghost" aria-label={gt("More quotation actions")} />
          }
        >
          <EllipsisIcon aria-hidden="true" />
        </MenuTrigger>
        <MenuPopup ref={menuPopupRef}>
          <MenuItem onClick={() => onAction("choose-chat")}>
            <T>Add to another chat…</T>
          </MenuItem>
          <MenuItem onClick={() => onAction("new-chat")}>
            <T>New Chat</T>
          </MenuItem>
          {canAppend ? (
            <MenuItem onClick={() => onAction("choose-note")}>
              <T>Choose note file…</T>
            </MenuItem>
          ) : null}
        </MenuPopup>
      </Menu>
    </>
  );
}
