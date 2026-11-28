import { expect, it } from "vite-plus/test";

import { captureFileSelection } from "./readingRange";

it("reads the selected lines from the file editor's shadow root", () => {
  const panel = document.createElement("section");
  const host = document.createElement("div");
  panel.append(host);
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = "<p>First line</p><p>Second line</p>";
  document.body.append(panel);

  const selection = document.getSelection()!;
  try {
    const first = shadow.querySelector("p")!;
    const last = shadow.querySelector("p:last-child")!;
    selection.setBaseAndExtent(first.firstChild!, 0, last.firstChild!, "Second line".length);
    expect(selection.toString()).toBe("First line\n\nSecond line");
    expect(captureFileSelection(panel, shadow)).toBe("First line\n\nSecond line");
    expect(captureFileSelection(document.createElement("section"), shadow)).toBeNull();
  } finally {
    selection.removeAllRanges();
    panel.remove();
  }
});
