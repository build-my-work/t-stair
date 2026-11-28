import type { StairBookLocator } from "@t3tools/contracts";
import { readingTextFingerprint } from "~/components/files/fileContentRevision";

export interface ReadingSelection {
  readonly text: string;
  readonly locator: Pick<StairBookLocator, "start" | "range">;
}

export function textLocation(contents: string, text: string, knownStart?: number) {
  let start = knownStart;
  if (start === undefined || !contents.startsWith(text, start)) {
    start = contents.indexOf(text);
    if (start < 0 || contents.lastIndexOf(text) !== start) return null;
  }
  return { start, line: contents.slice(0, start).split(/\r\n?|\n/).length - 1 };
}

function selectedRange(root: HTMLElement) {
  const selection = root.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  return { selection, range: selection.getRangeAt(0) };
}

function containsRange(root: HTMLElement, range: Range): boolean {
  return root.contains(range.startContainer) && root.contains(range.endContainer);
}

export function captureFileSelection(
  root: HTMLElement,
  sourceRoot: ShadowRoot | null | undefined,
): string | null {
  if (sourceRoot && root.contains(sourceRoot.host)) {
    const selection = root.ownerDocument.getSelection();
    const range = selection?.getComposedRanges?.({ shadowRoots: [sourceRoot] })[0];
    if (
      range &&
      sourceRoot.contains(range.startContainer) &&
      sourceRoot.contains(range.endContainer)
    )
      return selection.toString().trim() || null;
  }
  const selected = selectedRange(root);
  return selected && containsRange(root, selected.range)
    ? selected.range.toString().trim() || null
    : null;
}

export function captureReadingSelection(root: HTMLElement): ReadingSelection | null {
  const selected = selectedRange(root);
  if (!selected || !containsRange(root, selected.range)) return null;
  const text = selected.selection.toString().trim();
  const raw = selected.range.toString();
  const trimmedRaw = raw.trim();
  if (!text || !trimmedRaw) return null;
  const before = root.ownerDocument.createRange();
  before.selectNodeContents(root);
  before.setEnd(selected.range.startContainer, selected.range.startOffset);
  const start = before.toString().length + (raw.length - raw.trimStart().length);
  return {
    text,
    locator: {
      start,
      // Layout and text transforms can change the copied text without changing the DOM range.
      range: { end: start + trimmedRaw.length, fingerprint: readingTextFingerprint(trimmedRaw) },
    },
  };
}

export function findReadingRange(root: HTMLElement, selection: ReadingSelection): Range | null {
  const doc = root.ownerDocument;
  const { start, range: savedRange } = selection.locator;
  const contents = root.textContent ?? "";
  const end = savedRange?.end ?? start + selection.text.length;
  if (end <= start || end > contents.length) return null;
  const raw = contents.slice(start, end);
  if (savedRange ? readingTextFingerprint(raw) !== savedRange.fingerprint : raw !== selection.text)
    return null;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const range = doc.createRange();
  let offset = 0;
  let began = false;
  let node = walker.nextNode();
  while (node) {
    const next = offset + (node.textContent?.length ?? 0);
    if (!began && start < next) {
      range.setStart(node, start - offset);
      began = true;
    }
    if (began && end <= next) {
      range.setEnd(node, end - offset);
      return range;
    }
    offset = next;
    node = walker.nextNode();
  }
  return null;
}

function showReadingRange(root: HTMLElement, range: Range, block: ScrollLogicalPosition): void {
  const windowSelection = root.ownerDocument.getSelection();
  windowSelection?.removeAllRanges();
  windowSelection?.addRange(range);
  const element = range.startContainer.parentElement;
  element?.scrollIntoView({ block, inline: "nearest" });
}

export function observeReadingRanges<Selection extends ReadingSelection>(
  root: HTMLElement,
  label: string,
  selections: ReadonlyArray<Selection>,
  reveal?: Selection,
  onRevealed?: (selection: Selection) => void,
  {
    findRange = findReadingRange,
    revealBlock = "center",
  }: {
    findRange?: (root: HTMLElement, selection: Selection) => Range | null;
    revealBlock?: ScrollLogicalPosition;
  } = {},
): () => void {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const highlights = win?.CSS.highlights;
  const name = `stair-highlight-${label.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const style = doc.createElement("style");
  style.textContent = `::highlight(${name}) { background: rgb(250 204 21 / 45%); }`;
  if (highlights && selections.length > 0) doc.head.append(style);
  let revealed = false;
  const update = () => {
    if (highlights && selections.length > 0) {
      const ranges = selections.flatMap((selection) => {
        const range = findRange(root, selection);
        return range ? [range] : [];
      });
      highlights.set(name, new Highlight(...ranges));
    }
    if (!reveal || revealed) return;
    const range = findRange(root, reveal);
    if (!range) return;
    revealed = true;
    showReadingRange(root, range, revealBlock);
    onRevealed?.(reveal);
  };
  const observer = new MutationObserver(update);
  observer.observe(root, { childList: true, characterData: true, subtree: true });
  update();
  return () => {
    observer.disconnect();
    highlights?.delete(name);
    style.remove();
  };
}
