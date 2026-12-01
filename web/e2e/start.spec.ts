import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import { closeProject, freshProject, openByPath, settle, startScreen, total } from "./helpers";

test.beforeEach(async ({ page }) => {
  await startScreen(page);
});

test.afterEach(async ({ page }) => {
  await settle(page);
});

test("opens an existing project in two clicks", async ({ page }) => {
  const ddb = freshProject();
  await page.evaluate((p) => localStorage.setItem("kemomichi.lastFolder", p), dirname(ddb));
  await page.reload();
  await expect(page.getByRole("heading", { name: "続きから" })).toHaveCount(0);
  await page.getByRole("button", { name: "プロジェクトを開く" }).click();
  await expect(page.getByRole("option", { name: /\.ddb/i })).toHaveCount(0);
  await page.getByRole("button", { name: "このフォルダで判読を始める" }).click();
  await expect(page.getByTestId("position")).toHaveText(`1 / ${total()}`);
});

test("multiple projects are chosen by survey name", async ({ page }) => {
  const ddb = freshProject();
  copyFileSync(ddb, join(dirname(ddb), "山地調査.ddb"));
  await page.evaluate((p) => localStorage.setItem("kemomichi.lastFolder", p), dirname(ddb));
  await page.reload();
  await page.getByRole("button", { name: "プロジェクトを開く" }).click();
  await expect(page.getByRole("button", { name: "このフォルダで判読を始める" })).toHaveCount(0);
  await page.getByRole("button", { name: "山地調査", exact: true }).click();
  await expect(page.getByTestId("match-count")).toHaveText(`${total()} 件`);
  await expect(page.getByText("山地調査.ddb", { exact: true })).toBeVisible();
});

test("a folder with no project goes directly to creation in that folder", async ({ page }) => {
  const root = dirname(freshProject());
  const child = join(root, "新しい調査");
  mkdirSync(child);
  copyFileSync(join(root, "TimelapseTemplate.tdb"), join(child, "調査票.tdb"));
  await page.evaluate((p) => localStorage.setItem("kemomichi.lastFolder", p), root);
  await page.reload();
  await page.getByRole("button", { name: "プロジェクトを開く" }).click();
  await page.getByRole("button", { name: "新しい調査", exact: true }).click();
  const createHere = page.getByRole("button", { name: "このフォルダで新規作成" });
  await expect(createHere).toBeVisible();
  await page.getByLabel("読み取り専用").check();
  await expect(createHere).toBeDisabled();
  await page.getByLabel("読み取り専用").uncheck();
  await createHere.click();
  await expect(page.getByRole("button", { name: "入力項目を編集" })).toBeVisible();
  await expect(page.getByRole("dialog")).toContainText(child);
});

test("a missing path leaves the picker available for correction", async ({ page }) => {
  const missing = freshProject().replace("TimelapseTemplate.ddb", "nothing-here.ddb");
  await page.getByRole("button", { name: "プロジェクトを開く" }).click();
  await expect(page.locator(".listing")).toHaveAttribute("aria-label", /.+/);
  const path = page.getByRole("textbox", { name: "ファイル・フォルダのパス" });
  await path.fill(missing);
  await path.press("Enter");
  await expect(page.locator(".toast.error")).toBeVisible();
  await expect(path).toBeVisible();
  await expect(page.getByTestId("recent")).toHaveCount(0);
});

test("sample opens directly without asking for a destination", async ({ page }) => {
  await page.getByRole("button", { name: "サンプルデータで試す" }).click();
  await expect(page.getByTestId("match-count")).toHaveText(`${total()} 件`);
});

test("a single template can be used immediately or edited", async ({ page }) => {
  const ddb = freshProject();
  await page.getByRole("button", { name: "新規作成", exact: true }).click();
  await expect(page.locator(".listing")).toHaveAttribute("aria-label", /.+/);
  const path = page.getByRole("textbox", { name: "ファイル・フォルダのパス" });
  await path.fill(dirname(ddb));
  await path.press("Enter");
  await expect(page.getByRole("option", { name: /TimelapseTemplate.tdb/ })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: "次へ", exact: true }).click();
  await expect(page.getByRole("button", { name: "入力項目を編集" })).toBeVisible();
  await page.getByLabel("プロジェクト名（拡張子なし）").fill("New survey");
  await page.getByRole("button", { name: "作成", exact: true }).click();
  await expect(page.getByTestId("save-state")).toHaveText("保存済み");
  await expect(page.getByText("New survey.ddb", { exact: true })).toBeVisible();
});

test("opening by path shows the demo's file count and the first file", async ({ page }) => {
  await openByPath(page, freshProject());
  await expect(page.getByTestId("position")).toHaveText(`1 / ${total()}`);
  await expect(page.getByTestId("save-state")).toHaveText("保存済み");
  await expect(page.locator(".ro-banner")).toHaveCount(0);
});

test("read-only open: no saving, banner shown, species buttons locked", async ({ page }) => {
  await openByPath(page, freshProject(), { readOnly: true });
  await expect(page.getByTestId("save-state")).toHaveText("読み取り専用");
  await expect(page.locator(".ro-banner")).toContainText("読み取り専用で開いています");
  await expect(page.locator(".spc button.nm", { hasText: "SpeciesA" })).toBeDisabled();
  await page.getByRole("button", { name: "その他" }).click();
  await page.getByRole("menuitem", { name: "別のプロジェクトを開く" }).click();
  await page.getByTestId("recent").getByRole("button").first().click();
  await expect(page.getByTestId("save-state")).toHaveText("読み取り専用");
});

test("recent list: remembered after opening, survives reload, can be removed", async ({ page }) => {
  const ddb = freshProject();
  await openByPath(page, ddb);
  await page.getByRole("button", { name: "その他" }).click();
  await page.getByRole("menuitem", { name: "別のプロジェクトを開く" }).click();

  const recent = page.getByTestId("recent").getByRole("listitem");
  await expect(recent).toHaveCount(1);
  await expect(recent.locator(".pth")).toHaveText(ddb);
  await expect(recent.locator(".pr")).toHaveText(`1 / ${total()}`);

  // Back without choosing: the open project is still there.
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("match-count")).toHaveText(`${total()} 件`);

  // Kept in this browser across a reload.
  await closeProject(page);
  await page.reload();
  await expect(recent).toHaveCount(1);

  // Opening from the list works.
  await recent.locator("button").first().click();
  await expect(page.getByTestId("position")).toHaveText(`1 / ${total()}`);
  await page.getByRole("button", { name: "その他" }).click();
  await page.getByRole("menuitem", { name: "別のプロジェクトを開く" }).click();

  // × removes only the list entry.
  await page.getByRole("button", { name: `${await recent.locator(".nm").textContent()} を一覧から外す` }).click();
  await expect(page.getByTestId("recent")).toHaveCount(0);
  await closeProject(page);
  await page.reload();
  await expect(page.getByTestId("recent")).toHaveCount(0);
});

test("opening the same project twice keeps one list entry", async ({ page }) => {
  const ddb = freshProject();
  for (let i = 0; i < 2; i++) {
    await openByPath(page, ddb);
    await page.getByRole("button", { name: "その他" }).click();
    await page.getByRole("menuitem", { name: "別のプロジェクトを開く" }).click();
  }
  await expect(page.getByTestId("recent").getByRole("listitem")).toHaveCount(1);
});

test("broken stored list is ignored instead of breaking the screen", async ({ page }) => {
  await page.evaluate(() => localStorage.setItem("kemomichi.recent", "{not json"));
  await page.reload();
  await expect(page.getByTestId("recent")).toHaveCount(0);
  await page.evaluate(() => localStorage.setItem("kemomichi.recent", JSON.stringify([
    { path: "", name: "empty", total: 1, at: 1 }, // only the path is wrong
    { path: "x.ddb", name: "x" }, // fields missing
  ])));
  await page.reload();
  await expect(page.getByTestId("recent")).toHaveCount(0);
});

test("language toggle switches to English and back", async ({ page }) => {
  await page.getByRole("button", { name: "言語" }).click();
  await expect(page.getByRole("button", { name: "Open project", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Try with sample data" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: "Open project", exact: true })).toBeVisible(); // remembered
  await page.getByRole("button", { name: "Language" }).click();
  await expect(page.getByRole("button", { name: "プロジェクトを開く", exact: true })).toBeVisible();
});

test("start from a folder of photos without a template", async ({ page }) => {
  const root = dirname(freshProject());
  const folder = join(root, "設備点検");
  mkdirSync(folder);
  copyFileSync(join(root, "CamA", "2026-04", "IMG_0001.JPG"), join(folder, "点検.JPG"));
  await page.evaluate(p => localStorage.setItem("kemomichi.lastFolder", p), folder);
  await page.reload();
  await page.getByRole("button", { name: "プロジェクトを開く" }).click();
  await page.getByRole("button", { name: "このフォルダで新規作成" }).click();
  await expect(page.getByLabel("プロジェクト名（拡張子なし）")).toHaveValue("設備点検");
  await page.getByRole("button", { name: "この名前で作成" }).click();
  await expect(page.getByTestId("file-name")).toContainText("点検.JPG");
  await page.getByRole("button", { name: "設定", exact: true }).click();
  await expect(page.getByRole("tab", { name: "記録項目" })).toHaveAttribute("aria-selected", "true");
});
