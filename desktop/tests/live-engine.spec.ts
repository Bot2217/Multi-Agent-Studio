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
  await expect(page.getByText("fixture/model")).toBeVisible();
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
