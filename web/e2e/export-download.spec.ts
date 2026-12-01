import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { freshProject, openByPath, settle, startScreen, total } from "./helpers";

test("server users receive both CSV files on their computer", async ({ page }) => {
  await page.route("**/api/info", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), serverMode: true } });
  });
  await startScreen(page);
  await openByPath(page, freshProject());
  for (const [label, name, lines] of [
    ["入力データ（CSV）", "TimelapseTemplate.csv", total() + 1],
    ["時間計測（CSV）", "KemoMichiEvents.csv", 1],
  ] as const) {
    await page.getByRole("button", { name: /^書き出す/ }).click();
    const pending = page.waitForEvent("download");
    await page.getByRole("menuitem", { name: label }).click();
    const download = await pending;
    expect(download.suggestedFilename()).toBe(name);
    const bytes = readFileSync((await download.path())!);
    expect(bytes.subarray(0, 3).toString("hex")).toBe("efbbbf");
    expect(bytes.toString("utf8").trimEnd().split("\r\n")).toHaveLength(lines);
  }
  await settle(page);
});
