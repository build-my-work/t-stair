import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "A Notion project opens its page on creation and from the Browser menu",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("Demo");
    await t3.open();

    await screen.getByRole("combobox", "Projects").tap();
    await screen.getByRole("option", "Add project").tap();
    await screen.getByText("New project").tap();
    await screen.getByText("Create from a Notion page").tap();
    const url = "https://www.notion.so/Research-Notes-0123456789abcdef0123456789abcdef";
    await screen.getByRole("combobox").fill(url);
    await app.screenshot("create-from-notion");
    await screen.getByRole("button", "Create (Enter)").tap();

    const address = screen.getByRole("textbox", "Search or enter URL");
    await expect(address).toHaveValue(url);
    await app.screenshot("notion-project-browser");

    const addPanel = screen.getByRole("button", "Add panel surface");
    const browserMenu = screen.getByRole("menuitem", "Browser B");
    await addPanel.tap();
    await browserMenu.hover();
    await screen.getByRole("menuitem", "Default", { exact: true }).tap();
    await expect(address).toHaveValue("");
    await addPanel.tap();
    await browserMenu.hover();
    const openNotionPage = screen.getByRole("menuitem", "Open project Notion page");
    await expect(openNotionPage).toBeVisible();
    await app.screenshot("notion-project-browser-menu");
    await openNotionPage.tap();
    await expect(address).toHaveValue(url);

    const composer = browser.locator('[data-chat-composer-form="true"] [contenteditable="true"]');
    await composer.fill("Read the project Notion page.");
    await composer.press("Enter");
    await expect(screen.getByText("This turn is a replay.", { exact: false })).toBeVisible();
  },
);
