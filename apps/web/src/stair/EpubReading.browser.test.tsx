import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId, type StairBook } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { StrictMode } from "react";
import { expect, it, vi } from "vite-plus/test";

import EpubViewer from "~/components/files/EpubViewer";
import {
  captureEpubProgress,
  captureEpubSelection,
  findEpubReadingRange,
} from "~/components/files/epubReadingLocation";
import { readingTextFingerprint } from "~/components/files/fileContentRevision";
import { getThemeSnapshot, setAppearanceMode } from "~/hooks/useTheme";
import { useRightPanelStore, type BookQuotation } from "~/rightPanelStore";
import { act, render } from "../../test/render";
import "~/index.css";
import { StairReader, useBookReading } from "./Reader";
import { captureReadingSelection } from "./readingRange";

const saved = vi.hoisted(() => ({
  raw: "StraßePage markerContinued on a new paragraph",
  excerpt: "STRASSE\n\nContinued on a new paragraph",
}));
const { requestSelection } = vi.hoisted(() => ({ requestSelection: vi.fn() }));

vi.mock("./selection", () => ({ requestSelection }));
vi.mock(import("./noteOptions"), async (original) => ({
  ...(await original()),
  useStairNoteOptions: () => ({ kind: "file" }),
}));

const book = {
  environmentId: EnvironmentId.make("local"),
  projectId: ProjectId.make("reading-project"),
  threadId: ThreadId.make("reading-thread"),
  root: "project",
  workspaceRoot: "/workspace",
  relativePath: "book.epub",
  revision: "fixture-revision",
} satisfies StairBook;
const resumedBook = { ...book, relativePath: "reflow.epub" };

vi.mock(import("~/state/projects"), async (importOriginal) => {
  const original = await importOriginal();
  const { readingTextFingerprint } = await import("~/components/files/fileContentRevision");
  const bookState = Atom.make(
    AsyncResult.success({
      progress: { kind: "epub" as const, index: 1, offset: 80 },
      highlights: [
        {
          id: "77de4dff-3134-453f-a390-8fdf53cfbf4b",
          text: saved.excerpt,
          locator: {
            kind: "epub" as const,
            chapter: 1,
            title: "Reading resumed",
            start: 0,
            range: { end: saved.raw.length, fingerprint: readingTextFingerprint(saved.raw) },
          },
        },
      ],
    }),
  );
  const permission = Atom.make(false);
  const reflowedBookState = Atom.make(
    AsyncResult.success({
      progress: { kind: "epub" as const, index: 1, offset: 80, cfi: "epubcfi(/6/4!/4/4/1:0)" },
      highlights: [],
    }),
  );
  return {
    ...original,
    projectEnvironment: {
      ...original.projectEnvironment,
      readBook: (target) =>
        target.input.relativePath === resumedBook.relativePath ? reflowedBookState : bookState,
      updateBook: { ...original.projectEnvironment.updateBook, permissionAtom: () => permission },
    },
  };
});

it("resumes the saved EPUB chapter and preserves paragraph breaks in selected passages", async () => {
  const container = document.createElement("div");
  container.style.cssText = "display:flex;width:800px;height:600px";
  const loadPage = vi.fn();
  await using screen = await render(
    <StairReader book={book}>
      <EpubViewer
        name="Reading EPUB"
        book={{
          type: "epub",
          first: 0,
          rtl: false,
          contents: [{ index: 1, title: "Reading resumed", depth: 1 }],
          chapters: [
            { title: "Opening", linear: true },
            { title: "Reading resumed", linear: true },
          ],
        }}
        loadPage={loadPage}
        sizeBytes={undefined}
        response={{
          type: "epub-page",
          index: 1,
          result: {
            html: '<p style="text-transform:uppercase">Straße</p><span hidden>Page marker</span><p>Continued on a new paragraph</p><p id="selected">A new passage</p><span hidden>Another marker</span><p id="end">Next paragraph</p><div style="height:1500px"></div>',
          },
        }}
      />
    </StairReader>,
    { container },
  );
  await expect.element(screen.getByText("Chapter 2 of 2")).toBeVisible();
  expect(loadPage).toHaveBeenCalledWith(1);
  const frame = screen.container.querySelector("iframe");
  expect(frame?.sandbox.contains("allow-scripts")).toBe(false);
  const passage = await vi.waitFor(() => {
    const element = frame?.contentDocument?.getElementById("selected");
    expect(frame?.contentWindow?.scrollY).toBe(80);
    expect(element).toBeTruthy();
    return element!;
  });
  const range = passage.ownerDocument.createRange();
  const selection = passage.ownerDocument.getSelection();
  await screen.getByRole("button", { name: "Highlights" }).click();
  await screen
    .getByRole("button", { name: "Reading resumed · STRASSE Continued on a new paragraph" })
    .click();
  await vi.waitFor(() => expect(selection?.toString()).toBe(saved.excerpt));
  range.setStart(passage, 0);
  range.setEnd(passage.ownerDocument.getElementById("end")!, 1);
  selection?.removeAllRanges();
  selection?.addRange(range);
  passage.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  await expect.element(screen.getByRole("button", { name: "Add Chat" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Add Note" })).toBeVisible();
  const raw = "A new passageAnother markerNext paragraph";
  expect(captureReadingSelection(passage.ownerDocument.body)).toEqual({
    text: "A new passage\n\nNext paragraph",
    locator: {
      start: saved.raw.length,
      range: { end: saved.raw.length + raw.length, fingerprint: readingTextFingerprint(raw) },
    },
  });
  const bookSelection = captureEpubSelection(passage.ownerDocument.body, 1);
  expect(bookSelection?.locator.cfi).toBeDefined();
  if (!bookSelection) throw new Error("EPUB selection was lost.");
  expect(
    findEpubReadingRange(passage.ownerDocument.body, 1, {
      ...bookSelection,
      locator: { ...bookSelection.locator, start: 0 },
    })?.toString(),
  ).toBe(raw);
  expect(
    findEpubReadingRange(passage.ownerDocument.body, 0, {
      ...bookSelection,
      locator: { ...bookSelection.locator, start: 0 },
    }),
  ).toBeNull();
  const addNote = screen.getByRole("button", { name: "Add Note" });
  await addNote.click();
  const requestId = requestSelection.mock.lastCall?.[5];
  expect(requestId).toEqual(expect.any(String));
  await addNote.click();
  expect(requestSelection.mock.lastCall?.[5]).toBe(requestId);
  await screen.getByRole("button", { name: "Add Chat" }).click();
  expect(requestSelection).toHaveBeenCalledWith(
    expect.anything(),
    scopeThreadRef(book.environmentId, book.threadId),
    expect.objectContaining({
      locator: expect.objectContaining({ cfi: expect.stringMatching(/^epubcfi\(\/6\/4!/) }),
    }),
    "A new passage\n\nNext paragraph",
    "chat",
    requestId,
  );
  selection?.removeAllRanges();
  passage.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  await expect.element(addNote).not.toBeInTheDocument();
  selection?.addRange(range);
  passage.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  await addNote.click();
  expect(requestSelection.mock.lastCall?.[5]).not.toBe(requestId);
});

it.each(["reading size", "appearance", "publisher appearance", "publisher stylesheet"] as const)(
  "keeps the EPUB paragraph across a change in %s",
  async (change) => {
    const container = document.createElement("div");
    container.style.cssText = "display:flex;width:800px;height:600px";
    const loadPage = vi.fn();
    const font = change === "reading size" ? "10px/10px" : "24px/32px";
    const passage =
      change === "reading size"
        ? "Resume here."
        : "Reading resumes on this paragraph after a change in layout.";
    await using screen = await render(
      <StairReader book={resumedBook}>
        <EpubViewer
          name="Reflowed EPUB"
          book={{
            type: "epub",
            first: 0,
            rtl: false,
            contents: [],
            chapters: [
              { title: "Opening", linear: true },
              { title: "Resumed", linear: true },
            ],
          }}
          loadPage={loadPage}
          sizeBytes={undefined}
          response={{
            type: "epub-page",
            index: 1,
            result: {
              ...(change === "publisher appearance"
                ? { htmlAttrs: ' style="color-scheme:light"' }
                : {}),
              ...(change === "publisher stylesheet"
                ? { styles: [{ css: "html{color-scheme:dark}", media: "" }] }
                : {}),
              html: `<div style="height:1100px"></div><p id="resume" style="margin:0;font:${font} sans-serif">${passage}</p><p style="margin:0;font:${font} sans-serif">The next line belongs to a different passage.</p><div style="height:600px"></div><p id="later">The reader moved to this paragraph.</p><div style="height:900px"></div>`,
            },
          }}
        />
      </StairReader>,
      { container },
    );

    const frame = screen.container.querySelector("iframe");
    const doc = await vi.waitFor(() => {
      const doc = frame?.contentDocument;
      const paragraph = doc?.getElementById("resume");
      expect(frame?.contentWindow?.scrollY).toBeGreaterThan(1_000);
      expect(Math.abs(paragraph?.getBoundingClientRect().top ?? Infinity)).toBeLessThan(5);
      return doc!;
    });
    expect(loadPage).toHaveBeenCalledWith(1);
    expect(captureEpubProgress(doc.body, 1)).toMatchObject({
      kind: "epub",
      index: 1,
      cfi: expect.stringMatching(/^epubcfi\(\/6\/4!\/4\/4\/1:\d+\)$/),
    });
    if (change === "reading size") {
      await screen.getByRole("button", { name: "Increase reading size" }).click();
      await expect.element(screen.getByText("125%")).toBeVisible();
      await vi.waitFor(() =>
        expect(Math.abs(doc.getElementById("resume")!.getBoundingClientRect().top)).toBeLessThan(6),
      );
      return;
    }

    const later = doc.getElementById("later")!;
    doc.defaultView!.scrollBy(0, later.getBoundingClientRect().top);
    await vi.waitFor(() => expect(Math.abs(later.getBoundingClientRect().top)).toBeLessThan(6));
    const previousTheme = getThemeSnapshot();
    const publisherScheme =
      change === "publisher appearance"
        ? "light"
        : change === "publisher stylesheet"
          ? "dark"
          : null;
    const currentScheme = publisherScheme ?? previousTheme.resolvedTheme;
    const newScheme = currentScheme === "light" ? "dark" : "light";
    const expectedScheme = publisherScheme ?? newScheme;
    try {
      await act(() => setAppearanceMode(newScheme));
      await vi.waitFor(() => {
        const current = frame?.contentDocument;
        expect(current?.defaultView?.getComputedStyle(current.documentElement).colorScheme).toBe(
          expectedScheme,
        );
        expect(current).toBe(doc);
        expect(Math.abs(later.getBoundingClientRect().top)).toBeLessThan(6);
      });
    } finally {
      await act(() => setAppearanceMode(previousTheme.appearanceMode));
    }
  },
);

it("keeps an opened quotation through Strict Mode effect replay", async () => {
  const thread = scopeThreadRef(book.environmentId, book.threadId);
  const threadKey = scopedThreadKey(thread);
  const quotation: BookQuotation = {
    id: "reading-quotation",
    locator: { kind: "epub", chapter: 1, title: "Reading resumed", start: 0 },
    projectId: book.projectId,
    workspaceRoot: book.workspaceRoot,
    revision: book.revision,
    text: "A saved quotation",
  };
  function OpenedQuotation() {
    return <p>{useBookReading()?.reveal?.text}</p>;
  }
  function ReaderWithPendingQuotation() {
    const pending = useRightPanelStore((state) => {
      const surface = state.byThreadKey[threadKey]?.surfaces[0];
      return surface?.kind === "file" ? surface.bookQuotation : undefined;
    });
    return (
      <StairReader book={book} quotation={pending}>
        <OpenedQuotation />
      </StairReader>
    );
  }

  useRightPanelStore
    .getState()
    .openFile(thread, book.relativePath, undefined, "kept", "project", quotation);
  try {
    await using screen = await render(
      <StrictMode>
        <ReaderWithPendingQuotation />
      </StrictMode>,
      // StrictMode must be the React root to replay mount effects.
      { router: false },
    );
    await expect.element(screen.getByText("A saved quotation")).toBeVisible();
    expect(useRightPanelStore.getState().settleFileQuotation(thread, quotation.id)).toBe(false);
  } finally {
    useRightPanelStore.getState().closeAllSurfaces(thread);
  }
});
