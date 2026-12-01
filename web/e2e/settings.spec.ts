import { cpSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { settle, startScreen } from "./helpers";

// A project whose template has only the standard fields: no species, nothing for stays.
// Settings must be enough to get from there to a working palette and stay columns.
const TMP = resolve(dirname(fileURLToPath(import.meta.url)), ".tmp");
const PRISTINE = join(TMP, "pristine");
const FILES = ["IMG_0001.JPG", "IMG_0002.JPG", "IMG_0003.JPG"];
let runs = 0;

async function bareProject(page: Page): Promise<string> {
  const dir = join(TMP, "runs", `bare-${Date.now()}-${process.pid}-${runs++}`);
  mkdirSync(join(dir, "CamA"), { recursive: true });
  for (const f of FILES) cpSync(join(PRISTINE, "CamA", "2026-04", f), join(dir, "CamA", f));
  const template = join(PRISTINE, "TimelapseTemplate.tdb");
  const preview = await (await page.request.get("/api/template", { params: { path: template, folder: dir } })).json();
  const draft = { name: "Bare", revision: preview.revision,
    controls: preview.controls.filter((c: { standard: boolean }) => c.standard)
      .map(({ standard: _s, ...c }: { standard: boolean }) => c) };
  const job = await (await page.request.post("/api/project/create", { data: { folder: dir, template, draft } })).json();
  await expect.poll(async () => (await (await page.request.get(`/api/jobs/${job.id}`)).json()).status).toBe("done");
  return join(dir, "Bare.ddb");
}

const dialog = (page: Page) => page.getByRole("dialog", { name: "設定" });
async function openSettings(page: Page) {
  await page.getByRole("button", { name: "設定", exact: true }).click();
  await expect(dialog(page)).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await startScreen(page);
  await bareProject(page);
  await page.goto("/");
  await expect(page.getByTestId("match-count")).toHaveText(`${FILES.length} 件`);
});

test.afterEach(async ({ page }) => {
  await settle(page);
});

test("a project with no species: add them in settings, then use them with the number keys", async ({ page }) => {
  await page.getByRole("button", { name: "入力ボタンを設定", exact: true }).click();
  const d = dialog(page);
  await expect(d.getByRole("tab", { name: "入力ボタン", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(d.locator("#ev-entry")).toHaveCount(0);
  const add = d.getByRole("button", { name: "ボタンを追加" });
  const name = d.getByRole("textbox", { name: "新しいボタン名" });
  await name.fill("   ");
  await expect(add).toBeDisabled();

  await name.fill("タヌキ");
  await name.press("Enter");
  await expect(d.getByRole("combobox", { name: "タヌキのキー" })).toHaveValue("1");
  await expect(name).toHaveValue("");
  await name.fill("Deer");
  await add.click();
  await expect(d.getByRole("combobox", { name: "Deerのキー" })).toHaveValue("2");
  await expect(d.getByText("Deer (Deer)")).toHaveCount(0);
  await expect(d.getByRole("combobox", { name: "Deerの個数の記録先" })).toBeHidden();
  await d.getByRole("button", { name:"個数欄" }).click();
  await expect(d.getByRole("combobox", { name: "Deerの個数の記録先" })).toHaveValue("");
  const count = d.getByRole("combobox", { name: "タヌキの個数の記録先" });
  await expect(count).toHaveValue("");
  await count.selectOption("+");
  await expect(count).toHaveValue("Species1Count");

  await name.fill("タヌキ");
  await add.click();
  await expect(page.getByText("同じ名前の項目がすでにあります: タヌキ")).toBeVisible();
  await expect(d.locator(".settings-species tbody tr")).toHaveCount(2);
  await d.getByRole("button", { name: "閉じる" }).click();
  await expect(d).toBeHidden();
  const palette = page.locator(".pal");
  await expect(palette.getByRole("button", { name: /タヌキ/ }).first()).toBeVisible();
  await expect(palette.getByRole("button", { name: /Deer/ }).first()).toBeVisible();
  const saved = page.waitForResponse((r) => r.url().endsWith("/api/files") && r.request().method() === "PATCH" && r.ok());
  await page.locator("body").click({ position: { x: 1, y: 1 } });
  await page.keyboard.press("1");
  await saved;
  const rows = await (await page.request.get("/api/files?limit=1")).json();
  expect(rows.rows[0].values.Species1).toBe("true");
  expect(rows.rows[0].values.Deer).toBe("false");
});

test("the timing panel opens its column settings directly; additions survive closing", async ({ page }) => {
  await page.getByRole("button", { name: /時間計測/ }).click();
  await page.getByRole("button", { name: "記録先を設定" }).click();
  const d = dialog(page);
  await expect(d.getByRole("tab", { name: "時間計測" })).toHaveAttribute("aria-selected", "true");
  await expect(d.locator("#ev-speciesName")).toBeHidden();
  await d.getByRole("button", {name: "時間の記録先を作成"}).click();
  const expected = {entry: "EntrySec", exit: "ExitSec", duration: "StayDuration"};
  for (const [id, column] of Object.entries(expected)) await expect(d.locator(`#ev-${id}`)).toHaveValue(column);
  const afterTimes = await (await page.request.get("/api/project")).json();
  expect(afterTimes.controls.filter((c: {standard: boolean}) => !c.standard)).toHaveLength(3);
  await d.getByText("分類・対象IDなど", {exact: true}).click();
  await d.locator("#ev-startInside").selectOption("+create");
  await expect(d.locator("#ev-startInside")).toHaveValue("InsideAtStart");
  await expect(d.locator("#ev-entry option:checked")).toHaveText("開始（秒）");
  await page.keyboard.press("Escape");
  await expect(d).toBeHidden();
  const project = await (await page.request.get("/api/project")).json();
  expect(Object.fromEntries(Object.keys(expected).map((k) => [k, project.eventColumns[k]]))).toEqual(expected);
  await expect(page.getByRole("button", { name: "記録先を設定" })).toHaveCount(0);
  await openSettings(page);
  await expect(d.locator(".settings-species tbody tr")).toHaveCount(0);
  await d.getByRole("tab", {name:"時間計測"}).click();
  await expect(d.locator("#ev-startInside")).toBeHidden();
  await d.getByText("分類・対象IDなど", {exact:true}).click();
  await expect(d.locator("#ev-startInside")).toHaveValue("InsideAtStart");
  const gap = d.getByRole("spinbutton", {name:"連続した撮影とみなす間隔（秒）"});
  await gap.fill("0");
  await gap.press("Enter");
  await expect(gap).toHaveValue("0");
  await d.getByRole("button", {name:"閉じる"}).click();
  await expect.poll(async () => (await (await page.request.get("/api/project")).json()).eventColumns.continuityGap).toBe(0);
  await page.reload();
  await openSettings(page);
  await d.getByRole("tab", {name:"時間計測"}).click();
  await d.getByText("分類・対象IDなど", {exact:true}).click();
  await expect(gap).toHaveValue("0");
});

test("changes are saved before the next action; occupied shortcuts swap", async ({ page }) => {
  await openSettings(page);
  const d = dialog(page);
  await d.getByRole("tab", {name:"時間計測"}).click();
  await d.getByText("分類・対象IDなど", {exact:true}).click();
  await d.getByRole("button", {name:"時間の記録先を作成"}).click();
  await expect(d.locator("#ev-entry")).toHaveValue("EntrySec");
  await d.locator("#ev-entry").selectOption("");
  await d.locator("#ev-entry").selectOption("+create");
  await expect(d.locator("#ev-entry")).toHaveValue("EntrySec2");
  await expect(d.locator("#ev-exit")).toHaveValue("ExitSec");
  const project = await (await page.request.get("/api/project")).json();
  const labels = project.controls.map((c: { dataLabel: string }) => c.dataLabel);
  expect(labels.filter((l: string) => /^(EntrySec|ExitSec|StayDuration)/.test(l)).sort())
    .toEqual(["EntrySec", "EntrySec2", "ExitSec", "StayDuration"]);

  await d.getByRole("tab", {name:"入力ボタン", exact:true}).click();
  const name = d.getByRole("textbox", { name: "新しいボタン名" });
  await name.fill("タヌキ");
  await name.press("Enter");
  const first = d.getByRole("combobox", { name: "タヌキのキー" });
  await expect(first).toHaveValue("1");
  await first.selectOption("2");
  await name.fill("Deer");
  await name.press("Enter");
  const second = d.getByRole("combobox", { name:"Deerのキー" });
  await expect(second).toHaveValue("1");
  await first.selectOption("1");
  await expect(second).toHaveValue("2");
  await d.getByRole("button",{name:"閉じる"}).click();
  await openSettings(page);
  await d.getByRole("tab", {name:"入力ボタン"}).click();
  await expect(first).toHaveValue("1");
  await expect(second).toHaveValue("2");
});

test("a failed write shows the previously saved choice", async ({page}) => {
  await openSettings(page);
  const d = dialog(page);
  await d.getByRole("tab", {name:"入力ボタン"}).click();
  await page.route("**/api/settings/palette", route => route.fulfill({status:409, json:{error:"error.noProject"}}));
  const choice=d.getByRole("checkbox",{name:"1ファイルにつき1つだけ選ぶ"});
  await choice.click();
  await expect(page.locator(".toast.error")).toBeVisible();
  await expect(choice).not.toBeChecked();
  await expect(choice).toBeEnabled();
});


test("read-only projects keep record settings locked and language available", async ({page}) => {
  const project = await (await page.request.get("/api/project")).json();
  await settle(page);
  expect((await page.request.post("/api/project/open", {data:{path:project.path, readOnly:true}})).ok()).toBe(true);
  await page.reload();
  await openSettings(page);
  const d = dialog(page);
  await expect(d.getByRole("textbox", {name:"新しい項目名"})).toBeDisabled();
  await d.getByRole("tab", {name:"入力ボタン"}).click();
  await expect(d.getByRole("textbox", { name:"新しいボタン名" })).toBeDisabled();
  await d.getByRole("tab", {name:"時間計測"}).click();
  await d.getByText("分類・対象IDなど", {exact:true}).click();
  await expect(d.locator("#ev-entry")).toBeDisabled();
  await d.getByRole("tab", {name:"表示"}).click();
  await d.getByRole("combobox",{name:"言語"}).selectOption("en");
  const en = page.getByRole("dialog",{name:"Settings",exact:true});
  await expect(en.getByRole("tab",{name:"Display"})).toHaveAttribute("aria-selected","true");
  await en.getByRole("button",{name:"Close"}).click();
  await expect(en).toBeHidden();
});

test("re-enabling a species restores its saved count column and an available shortcut", async ({page}) => {
  await openSettings(page);
  const d = dialog(page);
  await d.getByRole("tab", {name:"入力ボタン"}).click();
  const name = d.getByRole("textbox", {name:"新しいボタン名"});
  await name.fill("Deer");
  await name.press("Enter");
  const key = d.getByRole("combobox", {name:"Deerのキー"});
  await key.selectOption("8");
  const mappings = d.getByRole("button", {name:"個数欄"});
  await mappings.click();
  const count = d.getByRole("combobox", {name:"Deerの個数の記録先"});
  await count.selectOption("+");
  await expect(count).toHaveValue("DeerCount");
  const use = d.getByRole("checkbox", {name:"Deer", exact:true});
  await use.click();
  await expect(use).not.toBeChecked();
  await expect(key).toBeDisabled();
  await d.getByRole("button", {name:"閉じる"}).click();
  await page.reload();
  await openSettings(page);
  await d.getByRole("tab", {name:"入力ボタン"}).click();
  await mappings.click();
  await use.click();
  await expect(use).toBeChecked();
  await expect(key).toHaveValue("8");
  await expect(count).toHaveValue("DeerCount");

  await use.click();
  await expect(use).not.toBeChecked();
  await name.fill("Boar");
  await name.press("Enter");
  const boar = d.getByRole("combobox", {name:"Boarのキー"});
  await boar.selectOption("8");
  await use.click();
  await expect(use).toBeChecked();
  await expect(boar).toHaveValue("8");
  await expect(key).toHaveValue("1");
  await expect(count).toHaveValue("DeerCount");
});

test("Escape, backdrop and tab switch finish editing the focused time gap", async ({page}) => {
  await openSettings(page);
  const d = dialog(page);
  const events = d.getByRole("tab", {name:"時間計測"});
  const gap = d.getByRole("spinbutton");
  await events.click();
  await d.getByText("分類・対象IDなど", {exact:true}).click();
  await gap.fill("17");
  await gap.press("Escape");
  await expect(d).toBeHidden();
  await openSettings(page);
  await events.click();
  await d.getByText("分類・対象IDなど", {exact:true}).click();
  await expect(gap).toHaveValue("17");

  await gap.fill("-1");
  await gap.press("Escape");
  await expect(d.getByRole("alert")).toBeVisible();
  await expect(gap).toHaveValue("-1");
  await d.getByText("分類・対象IDなど", {exact:true}).click();
  await expect(gap).toBeVisible();
  await gap.fill("18");
  await page.route("**/api/settings/eventColumns", route => route.fulfill({status:409, json:{error:"error.noProject"}}), {times:1});
  await gap.press("Escape");
  await expect(page.locator(".toast.error")).toBeVisible();
  await expect(d).toBeVisible();
  await expect(gap).toHaveValue("18");
  await expect(gap).toBeEnabled();
  await d.getByRole("tab", {name:"表示"}).click();
  await expect(d.getByRole("tab", {name:"表示"})).toHaveAttribute("aria-selected","true");
  await events.click();
  await d.getByText("分類・対象IDなど", {exact:true}).click();
  await expect(gap).toHaveValue("18");
  await gap.fill("19");
  await page.locator(".backdrop").click({position:{x:1,y:1}});
  await expect(d).toBeHidden();
  const project = await (await page.request.get("/api/project")).json();
  expect(project.eventColumns.continuityGap).toBe(19);
});

test("record fields open first, support typed additions, and remember pinned fields", async ({page}) => {
  await openSettings(page);
  const d = dialog(page);
  await expect(d.getByRole("tab", {name:"記録項目"})).toHaveAttribute("aria-selected", "true");
  const name = d.getByRole("textbox", {name:"新しい項目名"});
  const kind = d.getByRole("combobox", {name:"入力形式"});
  const add = d.getByRole("button", {name:"項目を追加"});
  await expect(add).toBeDisabled();
  for (const [label, type] of [["備考","Note"], ["温度","DecimalAny"], ["通過数","Counter"], ["要確認","Flag"], ["天候","FixedChoice"]]) {
    await name.fill(label);
    await kind.selectOption(type);
    if (type === "FixedChoice") {
      await expect(add).toBeDisabled();
      const choices = d.getByRole("textbox", {name:"選択肢（1行に1つ）"});
      await choices.fill("晴れ\n晴れ");
      await expect(add).toBeDisabled();
      await choices.fill("晴れ\n雨");
    }
    await name.press("Enter");
    await expect(d.getByRole("rowheader", {name:label, exact:true})).toBeVisible();
  }
  const pin = d.getByRole("button", {name:"備考を判読欄に固定"});
  const initial = await pin.getAttribute("aria-pressed");
  await pin.click();
  const changed = initial === "true" ? "false" : "true";
  await expect(pin).toHaveAttribute("aria-pressed", changed);
  await d.getByRole("button", {name:"閉じる"}).click();
  await page.reload();
  await openSettings(page);
  await expect(pin).toHaveAttribute("aria-pressed", changed);
  const project = await (await page.request.get("/api/project")).json();
  const weather = project.controls.find((c: {label:string}) => c.label === "天候");
  expect(weather.type).toBe("FixedChoice");
  expect(weather.choices).toEqual(["晴れ", "雨"]);
});

test("enable an existing checkbox, rename its button, and retain the original record column", async ({page}) => {
  await openSettings(page);
  const d = dialog(page);
  await d.getByRole("textbox", {name:"新しい項目名"}).fill("SpeciesA");
  await d.getByRole("combobox", {name:"入力形式"}).selectOption("Flag");
  await d.getByRole("button", {name:"項目を追加"}).click();
  await expect(d.getByRole("rowheader", {name:"SpeciesA"})).toBeVisible();
  await d.getByRole("tab", {name:"入力ボタン"}).click();
  const use = d.getByRole("checkbox", {name:"SpeciesA",exact:true});
  await expect(use).not.toBeChecked();
  await use.click();
  await expect(use).toBeChecked();
  await expect(d.getByRole("combobox", {name:"SpeciesAのキー"})).toHaveValue("1");
  const edit = d.getByRole("button", {name:"SpeciesAのボタン名を変更"});
  await edit.click();
  const label = d.getByRole("textbox", {name:"SpeciesAのボタン名を変更"});
  await label.fill("取り消し");
  await label.press("Escape");
  await expect(edit).toBeVisible();
  await edit.click();
  await label.fill("通過あり");
  await label.press("Enter");
  const renamed = d.getByRole("checkbox", {name:"通過あり", exact:true});
  await expect(renamed).toBeChecked();
  await renamed.click();
  await expect(renamed).not.toBeChecked();
  await d.getByRole("button", {name:"閉じる"}).click();
  await page.reload();
  await openSettings(page);
  await expect(d.getByRole("rowheader", {name:"SpeciesA"})).toBeVisible();
  await d.getByRole("tab", {name:"入力ボタン"}).click();
  await renamed.click();
  await expect(renamed).toBeChecked();
  await expect(d.getByRole("combobox", {name:"通過ありのキー"})).toHaveValue("1");
  await d.getByRole("button", {name:"閉じる"}).click();
  await expect(page.locator(".pal").getByRole("button", {name:/通過あり/}).first()).toBeVisible();
});
