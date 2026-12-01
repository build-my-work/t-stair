/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "A message selection opens a focused side chat with its own quotation draft",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const source = "first fixture turn complete";
    const excerpt = "fixture turn complete";
    const mainDraft = "Draft for the main conversation";
    const question = "What does this passage mean?";
    const project = await t3.project("Study");
    const thread = await t3.thread({
      project,
      title: "Photosynthesis",
      messages: ["Explain photosynthesis"],
      model: "multi-turn",
    });
    await browser.setViewport({ width: 1440, height: 900 });
    await t3.open(thread);
    await expect(screen.getByText(source, { exact: true })).toBeVisible();

    const mainComposer = browser.locator(
      '[data-testid="composer-editor"]:not([data-side-chat-pane] *)',
    );
    await mainComposer.fill(mainDraft);

    const bounds = await browser.evaluate(
      ({ source, excerpt }) => {
        const body = Array.from(document.querySelectorAll("[data-assistant-citation-source]")).find(
          (candidate) => candidate.textContent?.includes(source),
        );
        if (!body) throw new Error("The source message is missing");
        const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const offset = node.textContent?.indexOf(excerpt) ?? -1;
          if (offset < 0) continue;
          const range = document.createRange();
          range.setStart(node, offset);
          range.setEnd(node, offset + excerpt.length);
          const { left, right, top, height } = range.getBoundingClientRect();
          return { left, right, y: top + height / 2 };
        }
        throw new Error("The quoted text is missing");
      },
      { source, excerpt },
    );
    await browser.mouse.move(bounds.left + 0.25, bounds.y);
    await browser.mouse.down();
    await browser.mouse.move(bounds.right - 0.25, bounds.y);
    await browser.mouse.up();
    await screen.getByRole("button", "Ask in side chat").tap();

    const pane = browser.locator("[data-side-chat-pane]");
    const sideComposer = browser.locator('[data-side-chat-pane] [data-testid="composer-editor"]');
    await expect(sideComposer).toBeFocused();
    await expect(sideComposer.getByText(excerpt, { exact: true })).toBeVisible();
    await expect(mainComposer).toContainText(mainDraft);
    await expect(sideComposer).not.toContainText(mainDraft);
    await expect(pane.getByRole("button", "Add to chat")).toHaveAttribute("aria-disabled", "true");
    await app.screenshot("selected-quote-in-side-chat");

    await browser.keyboard.type(question);
    await browser.keyboard.press("Enter");
    const sent = browser.locator("[data-side-chat-pane] [data-user-message-body]");
    await expect(sent).toContainText(question);
    await expect(sent).toContainText(excerpt);
    await expect(pane.getByText(source, { exact: true })).toBeVisible();
    await expect(mainComposer).toContainText(mainDraft);
  },
);
