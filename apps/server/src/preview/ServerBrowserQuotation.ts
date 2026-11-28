import {
  isStairWebSelection,
  STAIR_QUOTE_MAX_CHARS,
  type StairWebSelection,
} from "@t3tools/contracts";
import { webSelectionAnchorScript } from "@t3tools/shared/webTextFragments";
import type { CDPSession } from "playwright-core";

interface Point {
  readonly x: number;
  readonly y: number;
}

interface BrowserFrameTree {
  readonly frame: {
    readonly id: string;
    readonly loaderId: string;
    readonly url: string;
    readonly urlFragment?: string;
  };
  readonly childFrames?: ReadonlyArray<BrowserFrameTree>;
}

function findFrame(tree: BrowserFrameTree, id: string): BrowserFrameTree["frame"] | undefined {
  if (tree.frame.id === id) return tree.frame;
  for (const child of tree.childFrames ?? []) {
    const found = findFrame(child, id);
    if (found) return found;
  }
}

const frameUrl = (frame: BrowserFrameTree["frame"]) => frame.url + (frame.urlFragment ?? "");

interface QuotationFrame {
  readonly session: CDPSession;
  readonly id: string;
  readonly loaderId: string;
  readonly url: string;
}

export interface BrowserQuotation {
  readonly selection: StairWebSelection;
  readonly frame: QuotationFrame;
}

async function framePoint(session: CDPSession, frameId: string, point: Point) {
  const owner = await session.send("DOM.getFrameOwner", { frameId });
  const { model } = await session.send("DOM.getBoxModel", { backendNodeId: owner.backendNodeId });
  // The iframe's content quad is in the session viewport, including scroll and CSS transforms.
  const [left, top, right, topRight, , , bottomLeft, bottom] = model.content;
  if (
    left === undefined ||
    top === undefined ||
    right === undefined ||
    topRight === undefined ||
    bottomLeft === undefined ||
    bottom === undefined
  )
    return null;
  const horizontal = { x: right - left, y: topRight - top };
  const vertical = { x: bottomLeft - left, y: bottom - top };
  const determinant = horizontal.x * vertical.y - horizontal.y * vertical.x;
  if (determinant === 0) return null;
  const x = point.x - left;
  const y = point.y - top;
  const offset = {
    x: (x * vertical.y - y * vertical.x) / determinant,
    y: (y * horizontal.x - x * horizontal.y) / determinant,
  };
  return offset.x >= 0 && offset.x < 1 && offset.y >= 0 && offset.y < 1 ? offset : null;
}

export async function captureQuotation(
  session: CDPSession,
  point: Point,
  frameSession: (frameId: string) => Promise<CDPSession | null>,
): Promise<BrowserQuotation | null> {
  const [{ frameTree }, { cssVisualViewport }] = await Promise.all([
    session.send("Page.getFrameTree"),
    session.send("Page.getLayoutMetrics"),
  ]);
  const hit = await session.send("DOM.getNodeForLocation", {
    x: Math.floor(point.x + cssVisualViewport.pageX),
    y: Math.floor(point.y + cssVisualViewport.pageY),
  });
  const { node } = await session.send("DOM.describeNode", { backendNodeId: hit.backendNodeId });
  const frameId = node.frameId ?? hit.frameId;
  const offsets = frameId === frameTree.frame.id ? null : await framePoint(session, frameId, point);
  if (frameId !== frameTree.frame.id && offsets === null) return null;
  const frame = findFrame(frameTree, frameId);
  if (!frame) {
    if (!offsets) return null;
    const child = await frameSession(frameId);
    if (!child || child === session) return null;
    const { cssLayoutViewport } = await child.send("Page.getLayoutMetrics");
    return captureQuotation(
      child,
      {
        x: offsets.x * cssLayoutViewport.clientWidth,
        y: offsets.y * cssLayoutViewport.clientHeight,
      },
      frameSession,
    );
  }

  const { executionContextId } = await session.send("Page.createIsolatedWorld", {
    frameId: frame.id,
    worldName: "t3-preview-quotation",
  });
  const { result } = await session.send("Runtime.evaluate", {
    contextId: executionContextId,
    expression: `(() => {
      const x = ${offsets ? `innerWidth * ${offsets.x}` : point.x};
      const y = ${offsets ? `innerHeight * ${offsets.y}` : point.y};
      const selection = getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
      const editable = (element) =>
        element?.isContentEditable || element?.closest("input, textarea, select");
      if (editable(document.elementFromPoint(x, y))) return null;
      const range = selection.getRangeAt(0);
      if (editable(range.startContainer.parentElement) || editable(range.endContainer.parentElement)) return null;
      if (![...range.getClientRects()].some(
        (r) => r.left <= x && x <= r.right && r.top <= y && y <= r.bottom
      )) return null;
      const anchor = (${webSelectionAnchorScript})(range);
      return {
        text: selection.toString().trim().slice(0, ${STAIR_QUOTE_MAX_CHARS}),
        source: { kind: "web", url: location.href, title: document.title.slice(0, 200), ...(anchor ? { anchor } : {}) },
      };
    })()`,
    returnByValue: true,
  });
  const selection: unknown = result.value;
  const url = frameUrl(frame);
  if (!isStairWebSelection(selection) || selection.source.url !== url) return null;
  return { selection, frame: { session, id: frame.id, loaderId: frame.loaderId, url } };
}

export async function isQuotationFrameCurrent({ session, id, loaderId, url }: QuotationFrame) {
  const { frameTree } = await session.send("Page.getFrameTree");
  const frame = findFrame(frameTree, id);
  return frame !== undefined && frame.loaderId === loaderId && frameUrl(frame) === url;
}
