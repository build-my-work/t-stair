import { expect, it, vi } from "vite-plus/test";

import { observeSelectionActions } from "./selectionActions";

it("keeps the selection while a portaled action receives focus or a pointer press", () => {
  const region = document.createElement("section");
  const toolbar = document.createElement("div");
  const popup = document.createElement("div");
  const menuItem = document.createElement("button");
  const outside = document.createElement("button");
  region.append(toolbar);
  popup.append(menuItem);
  document.body.append(region, popup, outside);

  const onDismiss = vi.fn();
  const observer = observeSelectionActions({
    element: region,
    getActionElement: () => toolbar,
    getActionPopup: () => popup,
    onSelection: vi.fn(),
    onDismiss,
  });
  try {
    menuItem.focus();
    menuItem.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true }));
    expect(onDismiss).not.toHaveBeenCalled();

    outside.focus();
    expect(onDismiss).toHaveBeenCalledExactlyOnceWith("cancel");
  } finally {
    observer.dispose();
    region.remove();
    popup.remove();
    outside.remove();
  }
});
