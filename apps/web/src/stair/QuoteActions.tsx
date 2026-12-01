import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { EllipsisIcon } from "lucide-react";
import type { Ref } from "react";

import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { stairNoteMenu, useStairNoteOptions } from "./noteOptions";
import type { QuoteAction } from "./selection";

export function QuoteActions({
  thread,
  onAction,
  menuPopupRef,
}: {
  thread: ScopedThreadRef;
  onAction: (action: QuoteAction) => void;
  menuPopupRef?: Ref<HTMLDivElement>;
}) {
  const gt = useGT();
  const [note, ...noteDestinations] = stairNoteMenu(useStairNoteOptions(thread), useMessages());
  return (
    <>
      <Button size="sm" variant="ghost" onClick={() => onAction("chat")}>
        <T>Add Chat</T>
      </Button>
      {note ? (
        <Button size="sm" variant="ghost" onClick={() => onAction("note")}>
          {note.label}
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
          {noteDestinations.map((item) => (
            <MenuItem key={item.id} onClick={() => onAction(item.id)}>
              {item.label}
            </MenuItem>
          ))}
        </MenuPopup>
      </Menu>
    </>
  );
}
