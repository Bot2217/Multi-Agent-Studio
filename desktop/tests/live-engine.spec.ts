import { expect, test, type Page } from "@playwright/test";

async function start(page: Page, story: string) {
  await page.goto(
    `/iframe.html?id=ulei-engine--${story}&globals=locale:en;mode:dark`,
  );
  await page
    .getByRole("textbox", { name: "What shall we build?" })
    .fill("Fixture task");
  await page
    .getByRole("textbox", { name: "Project folder" })
    .fill("/tmp/ulei-fixture");
  await page.getByRole("button", { name: "Run task", exact: true }).click();
}

test("live run consumes a replay without duplicating logs", async ({
  page,
}) => {
  await start(page, "replay");
  await expect(
    page.getByText("Fixture result from API", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("log").getByText("Fixture log from API"),
  ).toHaveCount(1);
  await expect(page.getByText("gemini/fixture")).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Download report" }),
  ).toBeVisible();
});

test("cancelling a live run awaits the terminal engine frame", async ({
  page,
}) => {
  await start(page, "stop");
  await expect(
    page.getByRole("log").getByText("Fixture log from API"),
  ).toBeVisible();
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.getByText("Stopped", { exact: true })).toBeVisible();
});

test("cancel while creating a task skips engine start", async ({ page }) => {
  await start(page, "early-stop");
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.getByText("Stopped", { exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("live sections show the engine inventory and model status", async ({
  page,
}) => {
  await page.goto(
    "/iframe.html?id=ulei-engine--replay&globals=locale:en;mode:dark",
  );
  const navigation = page.getByRole("navigation");
  await navigation.getByRole("button", { name: "Agents", exact: true }).click();
  await expect(page.getByText("Test engine agent")).toBeVisible();
  await navigation
    .getByRole("button", { name: "Local models", exact: true })
    .click();
  await expect(page.getByText("fixture:3b")).toBeVisible();
  await page.getByRole("button", { name: "Refresh list" }).click();
  await expect(page.getByText("fixture:3b")).toBeVisible();
});

test("live catalogue checks hardware fit and controls engine transfers", async ({
  page,
}) => {
  await page.goto(
    "/iframe.html?id=ulei-engine--replay&globals=locale:en;mode:dark",
  );
  await page
    .getByRole("navigation")
    .getByRole("button", { name: "Local models", exact: true })
    .click();
  const catalogue = page.getByRole("combobox", { name: "Model" });
  await catalogue.selectOption("team/model:32b");
  await expect(
    page.getByText("Fixture disk space is insufficient."),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Download anyway" }),
  ).toBeDisabled();
  await page
    .getByRole("checkbox", { name: "Only models that fit this computer" })
    .check();
  await expect(catalogue.locator("option")).toHaveCount(1);
  await page.getByRole("button", { name: "Download", exact: true }).click();
  await expect(
    page.getByRole("progressbar", { name: "team/model:7b" }),
  ).toHaveAttribute("value", "0.25");
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(page.getByText("Paused", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Resume", exact: true }).click();
  await expect(page.getByText("Downloading", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(page.getByText("Paused", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByText("Not downloaded", { exact: true })).toBeVisible();
  await expect(page.getByRole("progressbar")).toHaveCount(0);
});

test("choosing a project enables browsing its files and sets the run folder", async ({
  page,
}) => {
  await page.goto(
    "/iframe.html?id=ulei-engine--replay&globals=locale:en;mode:dark",
  );
  const nav = page.getByRole("navigation");
  await nav.getByRole("button", { name: "Files", exact: true }).click();
  await expect(
    page.getByText("Choose a folder to open its project files."),
  ).toBeVisible();
  await page.getByRole("button", { name: "Choose folder" }).click();
  await page.getByRole("button", { name: "docs", exact: true }).click();
  await page.getByRole("button", { name: "child.txt", exact: true }).click();
  await expect(
    page.getByText("Fixture content of docs/child.txt"),
  ).toBeVisible();
  await page.getByRole("button", { name: "Up one level" }).click();
  await expect(page.getByRole("button", { name: "README.md" })).toBeVisible();
  await nav.getByRole("button", { name: "Run", exact: true }).click();
  await expect(
    page.getByRole("textbox", { name: "Project folder" }),
  ).toHaveValue("/tmp/ulei-fixture");
});

test("live settings save launch limits and a hidden provider key", async ({
  page,
}) => {
  await page.goto(
    "/iframe.html?id=ulei-engine--replay&globals=locale:en;mode:dark",
  );
  await page
    .getByRole("navigation")
    .getByRole("button", { name: "Settings" })
    .click();
  const steps = page.getByRole("spinbutton", { name: "Steps per role" });
  await steps.fill("33");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  const key = page.getByLabel("New key");
  await key.fill("fixture-not-real");
  await page.getByRole("button", { name: "Save keys" }).click();
  await expect(key).toHaveValue("");
  await expect(page.getByRole("button", { name: "Remove key" })).toBeVisible();
  await expect(page.getByText("fixture-not-real")).toHaveCount(0);
});

test("live settings invoke SSH and inspect an HTTP MCP server", async ({
  page,
}) => {
  await page.goto(
    "/iframe.html?id=ulei-engine--replay&globals=locale:en;mode:dark",
  );
  await page
    .getByRole("navigation")
    .getByRole("button", { name: "Settings" })
    .click();
  await page.getByLabel("Host", { exact: true }).fill("fixture.local");
  await page.getByLabel("Command", { exact: true }).fill("pwd");
  await page
    .getByRole("main")
    .getByRole("button", { name: "Run", exact: true })
    .click();
  await expect(page.getByText("Fixture connection is ready.")).toBeVisible();
  await page.getByLabel("Server name").fill("notes");
  await page.getByLabel("Server address").fill("http://127.0.0.1:7337/mcp");
  await page.getByRole("button", { name: "Save server" }).click();
  await page.getByRole("button", { name: "Check connection" }).click();
  await expect(page.getByText("fixture_list")).toBeVisible();
});

test("a failed signed update can be dismissed", async ({ page }) => {
  await page.goto(
    "/iframe.html?id=ulei-engine--update&globals=locale:en;mode:dark",
  );
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/0\.2\.0/)).toBeVisible();
  await dialog.getByRole("button", { name: "Install and restart" }).click();
  await expect(dialog.getByRole("alert")).toContainText(
    "The current version is still available",
  );
  await dialog.getByRole("button", { name: "Later" }).click();
  await expect(dialog).toBeHidden();
});

test("first run opens key settings and returns to a runnable example", async ({
  page,
}) => {
  await page.goto(
    "/iframe.html?id=ulei-engine--first-run&globals=locale:en;mode:dark",
  );
  await page.getByRole("button", { name: /Google API key/ }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("New key").fill("fixture-not-real");
  await page.getByRole("button", { name: "Save keys" }).click();
  await expect(page.getByRole("button", { name: "Remove key" })).toBeVisible();
  await page
    .getByRole("navigation")
    .getByRole("button", { name: "Run", exact: true })
    .click();
  await expect(
    page.getByRole("textbox", { name: "Project folder" }),
  ).toHaveValue("/tmp/ulei-workspace");
  await page.getByRole("button", { name: "Run task", exact: true }).click();
  await expect(
    page.getByText("Fixture result from API", { exact: true }),
  ).toBeVisible();
});
