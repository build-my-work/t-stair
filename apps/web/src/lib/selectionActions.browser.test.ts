import { describe, expect, it, vi } from "vite-plus/test";
import { observeSelectionActions } from "./selectionActions";

describe("observeSelectionActions", () => {
  it("consumes Escape only while an action element is shown", () => {
    using stack = new DisposableStack();
    // A side chat pane listens around the viewport; the main chat listens on the window.
    const pane = stack.adopt(document.body.appendChild(document.createElement("div")), (e) =>
      e.remove(),
    );
    const element = pane.appendChild(document.createElement("div"));
    let actionElement: HTMLElement | null = document.createElement("button");
    const onDismiss = vi.fn(() => {
      actionElement = null;
    });
    const actions = observeSelectionActions({
      element,
      getActionElement: () => actionElement,
      onSelection: () => {},
      onDismiss,
    });
    stack.defer(() => actions.dispose());
    const reached: string[] = [];
    const onPane = () => reached.push("pane");
    const onWindow = () => reached.push("window");
    pane.addEventListener("keydown", onPane);
    window.addEventListener("keydown", onWindow);
    stack.defer(() => {
      pane.removeEventListener("keydown", onPane);
      window.removeEventListener("keydown", onWindow);
    });
    const escape = (target: EventTarget) => {
      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };

    expect(escape(element)).toBe(true);
    expect(reached).toEqual([]);
    expect(escape(element)).toBe(false);
    expect(reached).toEqual(["pane", "window"]);

    reached.length = 0;
    actionElement = document.createElement("button");
    expect(escape(document.body)).toBe(true);
    expect(reached).toEqual([]);
    expect(onDismiss).toHaveBeenCalledTimes(3);
  });
});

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
