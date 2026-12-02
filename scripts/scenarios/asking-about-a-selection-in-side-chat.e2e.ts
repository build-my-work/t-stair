/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

declare global {
  interface Window {
    sideChatForkGate: { requested: Promise<void>; release: () => void };
  }
}

test(
  "A second message selection stays available while a side chat opens",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const source = "first fixture turn complete";
    const excerpt = "fixture turn complete";
    const laterExcerpt = "first fixture";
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
    await browser.addInitScript(() => {
      const requested = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (typeof data !== "string" || !data.includes('"thread.fork"')) {
          return send.call(this, data);
        }
        const request = JSON.parse(data);
        if (request.tag !== "orchestration.dispatchCommand" || !request.payload?.sideChat) {
          return send.call(this, data);
        }
        requested.resolve();
        void released.promise.then(() => send.call(this, data));
      };
      window.sideChatForkGate = {
        requested: requested.promise,
        release: () => {
          WebSocket.prototype.send = send;
          released.resolve();
        },
      };
    });
    await t3.open(thread);
    await expect(screen.getByText(source, { exact: true })).toBeVisible();

    const mainComposer = browser.locator(
      '[data-testid="composer-editor"]:not([data-side-chat-pane] *)',
    );
    await mainComposer.fill(mainDraft);

    const selectExcerpt = async (text: string) => {
      const bounds = await browser.evaluate(
        ({ source, text }) => {
          const body = Array.from(
            document.querySelectorAll("[data-assistant-citation-source]"),
          ).find((candidate) => candidate.textContent?.includes(source));
          if (!body) throw new Error("The source message is missing");
          const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const offset = node.textContent?.indexOf(text) ?? -1;
            if (offset < 0) continue;
            const range = document.createRange();
            range.setStart(node, offset);
            range.setEnd(node, offset + text.length);
            const { left, right, top, height } = range.getBoundingClientRect();
            return { left, right, y: top + height / 2 };
          }
          throw new Error("The quoted text is missing");
        },
        { source, text },
      );
      await browser.mouse.move(bounds.left + 0.25, bounds.y);
      await browser.mouse.down();
      await browser.mouse.move(bounds.right - 0.25, bounds.y);
      await browser.mouse.up();
    };
    const askInSideChat = screen.getByRole("button", "Ask in side chat");
    try {
      await selectExcerpt(excerpt);
      await askInSideChat.tap();
      await browser.evaluate(() => window.sideChatForkGate.requested.then(() => null));
      await selectExcerpt(laterExcerpt);
      await askInSideChat.tap();
      expect(await browser.evaluate(() => window.getSelection()?.toString() ?? "")).toBe(
        laterExcerpt,
      );
    } finally {
      await browser.evaluate(() => {
        window.sideChatForkGate.release();
        return null;
      });
    }

    const pane = browser.locator("[data-side-chat-pane]");
    const sideComposer = browser.locator('[data-side-chat-pane] [data-testid="composer-editor"]');
    await expect(sideComposer.getByText(excerpt, { exact: true })).toBeVisible();
    const openedSideChat = await pane.getAttribute("data-side-chat-pane");
    expect(await browser.evaluate(() => window.getSelection()?.toString() ?? "")).toBe(
      laterExcerpt,
    );

    await app.screenshot("selection-retained-after-side-chat-opens");
    await askInSideChat.tap();
    await expect(sideComposer.getByText(laterExcerpt, { exact: true })).toBeVisible();
    expect(await pane.getAttribute("data-side-chat-pane")).toBe(openedSideChat);
    await expect(sideComposer.getByText(excerpt, { exact: true })).toBeVisible();
    await expect(sideComposer).toBeFocused();
    await expect(mainComposer).toContainText(mainDraft);
    await expect(sideComposer).not.toContainText(mainDraft);
    await expect(pane.getByRole("button", "Add to chat")).toHaveAttribute("aria-disabled", "true");
    await app.screenshot("selected-quote-in-side-chat");

    await browser.keyboard.type(question);
    await browser.keyboard.press("Enter");
    const sent = browser.locator("[data-side-chat-pane] [data-user-message-body]");
    await expect(sent).toContainText(question);
    await expect(sent).toContainText(laterExcerpt);
    await expect(pane.getByText(source, { exact: true })).toBeVisible();
    await expect(mainComposer).toContainText(mainDraft);

    await screen.getByRole("button", "Toggle right panel", { exact: true }).tap();
    await expect(pane).not.toBeVisible();
    await selectExcerpt(excerpt);
    await askInSideChat.tap();
    await expect(sideComposer.getByText(excerpt, { exact: true })).toBeVisible();
    expect(await pane.getAttribute("data-side-chat-pane")).not.toBe(openedSideChat);
  },
);
