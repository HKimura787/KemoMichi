import { ActionIcon } from "./ActionIcon";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { useI18n } from "../i18n";
import type { Info, Project, RecentProject, TemplateDraft } from "../types";
import { Dialog, FileBrowser, lastFolder, useToast } from "../ui";
import { readRecent, rememberProject, saveRecent } from "../recent";
import { TemplateWizard } from "./TemplateWizard";

export async function waitForJob(id: string, onProgress: (done: number, total: number) => void) {
  for (;;) {
    const job = await api.job(id);
    onProgress(job.done, job.total);
    if (job.status === "done") return job.result;
    if (job.status === "failed") throw Object.assign(new Error(job.error?.detail), job.error);
    await new Promise((r) => setTimeout(r, 400));
  }
}

export function OpenScreen({ info, onOpened, onCancel }: {
  info: Info; onOpened: (p: Project) => void; onCancel?: () => void;
}) {
  const { t, lang, setLang } = useI18n();
  const toast = useToast();
  const [recent, setRecent] = useState<RecentProject[]>(() => info.desktopHistory ? [] : readRecent());
  useEffect(() => {
    if (!info.desktopHistory) return;
    let active = true;
    api.recent().then((items) => { if (active) setRecent(items); }).catch(toast.error);
    return () => { active = false; };
  }, [info.desktopHistory, toast.error]);
  const [readOnly, setReadOnly] = useState(false);
  const [opening, setOpening] = useState(false);
  const operation = useRef(false);
  const [folder, setFolder] = useState<string>("");
  const [template, setTemplate] = useState<string | null>(null);
  const [creating, setCreating] = useState<string | null>(null);
  const [mode, setMode] = useState<"none" | "browse" | "folder" | "template">("none");
  const busy = opening || creating !== null;
  const closeDialog = useCallback(() => { if (!operation.current) setMode("none"); }, []);

  useEffect(() => {
    if (!onCancel || busy || mode !== "none") return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel, busy, mode]);

  const opened = (p: Project, demo = false) => {
    if (!info.desktopHistory && !demo) rememberProject(p);
    onOpened(p);
  };

  const open = async (path: string, ro = false) => {
    if (!path || operation.current) return;
    operation.current = true;
    setOpening(true);
    try {
      const p = await api.open(path, ro);
      setMode("none");
      opened(p);
    } catch (e) {
      toast.error(e);
    } finally {
      operation.current = false;
      setOpening(false);
    }
  };

  const create = async (tpl: string | null, demo: boolean, draft?: TemplateDraft, blankName?: string) => {
    if (operation.current) return;
    operation.current = true;
    try {
      setCreating(t("open.creating", { done: 0, total: "…" }));
      const job = demo ? await api.sample() : blankName !== undefined ? await api.createBlank(folder, blankName) : await api.create(folder, tpl, false, draft);
      await waitForJob(job.id, (done, total) => setCreating(t("open.creating", { done, total: total || "…" })));
      setMode("none");
      opened(await api.project(), demo);
    } catch (e: any) {
      if (draft || blankName !== undefined) throw e;
      toast.push("error", e?.error ? t(e.error, e.params) : t("error.unexpected"));
    } finally {
      operation.current = false;
      setCreating(null);
      if (!draft && blankName === undefined) setMode("none");
    }
  };

  const forget = async (path: string) => {
    if (info.desktopHistory) {
      try { setRecent(await api.forgetRecent(path)); } catch (e) { toast.error(e); }
    } else {
      const next = readRecent().filter((r) => r.path !== path);
      saveRecent(next);
      setRecent(next);
    }
  };

  const start = lastFolder(info.startFolders[0]?.path ?? "/");
  const dateFormat = new Intl.DateTimeFormat(lang === "ja" ? "ja-JP" : "en-GB", { dateStyle: "short" });
  return (
    <main className="open" aria-busy={busy}>
      {onCancel && (
        <button className="btn" style={{ alignSelf: "flex-start" }} disabled={busy} onClick={onCancel}>
          <ActionIcon name="previous" size={16} />{t("open.backToMain")}
        </button>
      )}
      <div className="start">
        <h1>KemoMichi</h1>
        {recent.length > 0 && <section aria-labelledby="recent-h">
          <h2 id="recent-h">{t("open.recent")}</h2>
          <ul className="rec" data-testid="recent">
            {recent.map((r) => {
              const f = r.position?.filter;
              const criteria = [f?.folder, f?.text, ...(f?.anyTrue ?? []),
                f?.allFalse?.length ? t("filter.unentered") : "", f?.deleted ? t("filter.deleted") : "",
                f?.detection ? t("filter.detection") : ""].filter(Boolean).join(" · ");
              return <li key={r.path}>
                <button type="button" disabled={busy} onClick={() => open(r.path, r.readOnly)} title={r.path}>
                  <span className="nm">{r.name.replace(/\.ddb$/i, "")}</span>
                  <span className="pr">{r.position?.ordinal && r.position.visible
                    ? `${r.position.ordinal} / ${r.position.visible}` : t("filter.count", { count: r.total })}</span>
                  <span className="pth">{r.path}</span><span className="dt">{dateFormat.format(new Date(r.at))}</span>
                  {(r.readOnly || criteria) && <small>{[r.readOnly ? t("open.readOnly") : "", criteria].filter(Boolean).join(" · ")}</small>}
                </button>
                <button type="button" className="forget" disabled={busy} onClick={() => forget(r.path)}
                        aria-label={t("open.forget", { name: r.name.replace(/\.ddb$/i, "") })}>×</button>
              </li>;
            })}
          </ul>
        </section>}
        <div className="launch-actions">
          <button className={`btn ${recent.length ? "" : "main"}`} disabled={busy}
                  onClick={() => setMode("browse")}>{t("open.openTitle")}</button>
          <button className="btn" disabled={busy} onClick={() => { setTemplate(null); setMode("folder"); }}>
            {t("open.newTitle")}
          </button>
        </div>
        <div className="sfoot">
          <button type="button" className="btn text small" disabled={busy} onClick={() => create(null, true)}>{t("open.demo")}</button>
          <span className="spacer" />
          <button type="button" className="btn text small" onClick={() => setLang(lang === "ja" ? "en" : "ja")}
                  aria-label={t("settings.language")}>{lang === "ja" ? "日本語 / EN" : "EN / 日本語"}</button>
        </div>
      </div>
      {opening && <p role="status">{t("open.opening")}</p>}
      {creating && <p role="status">{creating}</p>}
      {mode === "browse" && <Dialog title={t("open.openTitle")} wide onClose={closeDialog}>
        <fieldset className="open-controls" disabled={busy}>
          <FileBrowser start={start} kinds={["ddb"]} places={info.startFolders} selected={null}
                       onSelect={(item) => open(item.path, readOnly)}
                       projectPicker={{ readOnly, createHere: (path, candidate) => {
                         setFolder(path); setTemplate(candidate); setMode("template");
                       } }} />
          <label className="check"><input type="checkbox" checked={readOnly} onChange={(e) => setReadOnly(e.target.checked)} /> {t("open.readOnly")}</label>
        </fieldset>
        <button className="btn" disabled={busy} onClick={closeDialog}>{t("open.cancel")}</button>
      </Dialog>}
      {mode === "folder" && <Dialog title={t("open.chooseFolder")} wide onClose={closeDialog}
        actions={<><button className="btn" onClick={closeDialog}>{t("open.cancel")}</button>
          <button className="btn main" disabled={!folder} onClick={() => setMode("template")}>{t("open.next")}</button></>}>
        <FileBrowser start={folder || start} kinds={["tdb"]} places={info.startFolders} selected={template}
          onFolder={(next, files) => { setFolder(next); setTemplate(files.length === 1 ? files[0].path : null); }}
          onSelect={(item) => setTemplate(item.path)} />
      </Dialog>}
      {mode === "template" && <TemplateWizard info={info} folder={folder} initialTemplate={template}
        progress={creating} onBlank={name => create(null, false, undefined, name)} onCancel={closeDialog} onCreate={(tpl, draft) => create(tpl, false, draft)} />}
    </main>
  );
}
