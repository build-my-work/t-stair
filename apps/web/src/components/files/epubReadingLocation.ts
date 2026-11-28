import { StairEpubCfi, type StairBookProgress } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import EpubCFI from "epubjs/src/epubcfi.js";
import {
  captureReadingSelection,
  findReadingRange,
  type ReadingSelection,
} from "~/stair/readingRange";
import { readingTextFingerprint } from "./fileContentRevision";

export type EpubReadingProgress = Extract<StairBookProgress, { kind: "epub" }>;

export interface EpubReadingSelection extends ReadingSelection {
  readonly locator: ReadingSelection["locator"] & { readonly cfi?: string };
}

const isEpubCfi = Schema.is(StairEpubCfi);

function toCfi(range: Range, index: number): string | undefined {
  try {
    // Numeric steps keep authored IDs out of the XPath used to restore the CFI.
    const cfi = new EpubCFI(range, `/6/${(index + 1) * 2}`).toString().replace(/\[[^\]]*\]/g, "");
    return isEpubCfi(cfi) ? cfi : undefined;
  } catch {
    return undefined;
  }
}

function rangeAtCfi(root: HTMLElement, index: number, cfi: string | undefined): Range | null {
  if (!cfi || !isEpubCfi(cfi)) return null;
  try {
    const target = new EpubCFI(cfi);
    if (target.spinePos !== index) return null;
    const range = target.toRange(root.ownerDocument);
    return range && root.contains(range.startContainer) && root.contains(range.endContainer)
      ? range
      : null;
  } catch {
    return null;
  }
}

export function captureEpubSelection(
  root: HTMLElement,
  index: number,
): EpubReadingSelection | null {
  const selection = captureReadingSelection(root);
  if (!selection) return null;
  // DOM selection endpoints can be elements. CFI character offsets need text nodes.
  const range = findReadingRange(root, selection);
  const cfi = range && toCfi(range, index);
  return cfi ? { ...selection, locator: { ...selection.locator, cfi } } : selection;
}

export function findEpubReadingRange(
  root: HTMLElement,
  index: number,
  selection: EpubReadingSelection,
): Range | null {
  const range = rangeAtCfi(root, index, selection.locator.cfi);
  if (range && !range.collapsed) {
    const text = range.toString().trim();
    const expected = selection.locator.range;
    if (expected ? readingTextFingerprint(text) === expected.fingerprint : text === selection.text)
      return range;
  }
  return findReadingRange(root, selection);
}

function topVisibleCaret(root: HTMLElement, view: Window): Range | null {
  const doc = root.ownerDocument;
  const x = view.innerWidth / 4;
  const y = Math.min(1, view.innerHeight / 2);
  let range = doc.caretRangeFromPoint?.(x, y);
  if (!range) {
    const point = doc.caretPositionFromPoint?.(x, y);
    if (!point) return null;
    range = doc.createRange();
    range.setStart(point.offsetNode, point.offset);
  }
  if (range.startContainer.nodeType !== Node.TEXT_NODE || !root.contains(range.startContainer))
    return null;
  const rect = range.getBoundingClientRect();
  return rect.height > 0 && rect.bottom > 0 && rect.top < view.innerHeight ? range : null;
}

export function captureEpubProgress(root: HTMLElement, index: number): EpubReadingProgress {
  const view = root.ownerDocument.defaultView;
  const offset = Math.max(0, view?.scrollY ?? 0);
  const caret = view && offset > 0 ? topVisibleCaret(root, view) : null;
  const cfi = caret && toCfi(caret, index);
  return { kind: "epub", index, offset, ...(cfi ? { cfi } : {}) };
}

export function restoreEpubProgress(
  root: HTMLElement,
  progress: EpubReadingProgress,
  zoom: number,
): void {
  const view = root.ownerDocument.defaultView;
  if (!view) return;
  const range = rangeAtCfi(root, progress.index, progress.cfi);
  const rect = range?.collapsed ? range.getBoundingClientRect() : undefined;
  if (rect && rect.height > 0) view.scrollBy(0, rect.top);
  else view.scrollTo(0, progress.offset * (progress.zoom === undefined ? 1 : zoom / progress.zoom));
}
