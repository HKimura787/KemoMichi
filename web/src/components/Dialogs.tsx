import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { useI18n } from "../i18n";
import type { Control, EventColumns, Info, Palette, Project } from "../types";
import { Dialog, FileBrowser, useToast } from "../ui";

const timingKeys = ["entry", "exit", "duration"] as const;
const extraKeys = ["speciesName", "individual", "exitFile", "startInside", "endInside"] as const;
const eventKeys = [...timingKeys, ...extraKeys];
type EventKey = typeof eventKeys[number];
const digitKeys = [..."1234567890"];
const fieldKinds = ["Note", "FixedChoice", "DecimalAny", "Counter", "Flag"] as const;
type FieldKind = typeof fieldKinds[number];
const sections = ["fields", "species", "events", "display"] as const;
type Section = typeof sections[number];

export function SettingsDialog({ project, palette: suggested, initialSection = "fields", onClose, onProject }: {
  project: Project;
  palette: Palette;
  initialSection?: "fields" | "species" | "events";
  onClose: () => void;
  onProject: (p: Project) => void;
}) {
  const { t, lang, setLang } = useI18n();
  const toast = useToast();
  const [section, setSection] = useState<Section>(initialSection);
  useEffect(() => {
    document.getElementById(`settings-tab-${initialSection}`)?.focus();
  }, [initialSection]);
  const [newName, setNewName] = useState("");
  const [fieldName, setFieldName] = useState("");
  const [fieldKind, setFieldKind] = useState<FieldKind>("Note");
  const [fieldChoices, setFieldChoices] = useState("");
  const choiceLines = fieldChoices.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const canAddField = fieldName.trim() && (fieldKind !== "FixedChoice" ||
    (choiceLines.length > 0 && new Set(choiceLines).size === choiceLines.length));
  const [showCounts, setShowCounts] = useState(false);
  const [renaming, setRenaming] = useState<{flag:string; name:string} | null>(null);
  const pendingRename = useRef(renaming);
  pendingRename.current = renaming;
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const writing = useRef(false);
  const afterWrite = useRef<(() => void) | undefined>(undefined);
  const gapInput = useRef<HTMLInputElement>(null);
  const extraTargets = useRef<HTMLDetailsElement>(null);
  const [invalidGap, setInvalidGap] = useState(false);
  const { eventColumns, controls, readOnly } = project;
  const recordFields = controls.filter(c => !c.standard && c.visible && !project.lockedColumns.includes(c.dataLabel));
  const pinnedFields = Array.isArray(project.settings.pinnedFields)
    ? project.settings.pinnedFields.filter((label): label is string => recordFields.some(c => c.dataLabel === label)) : [];
  const savedGap = useRef(eventColumns.continuityGap);
  const flushEditsRef = useRef<(next?: () => void) => void>(() => {});
  const closeHandler = useRef(onClose);
  closeHandler.current = onClose;
  const close = useCallback((reason?: "escape" | "backdrop") => {
    if (reason === "escape" && pendingRename.current) {
      pendingRename.current = null;
      setRenaming(null);
      return;
    }
    flushEditsRef.current(() => closeHandler.current());
  }, []);
  const palette = project.settings.palette ?? suggested;
  const buttonNames = project.settings.buttonNames ?? {};
  const flags = controls.filter(c => c.visible && c.type === "Flag" && !project.lockedColumns.includes(c.dataLabel));
  const counters = controls.filter(c => c.type === "Counter" && !project.lockedColumns.includes(c.dataLabel));
  const active = palette.items.filter(item => flags.some(c => c.dataLabel === item.flag));
  const missingEvents = eventKeys.filter(key => !controls.some(c => c.dataLabel === eventColumns[key]));
  const nameOf = (c: Control) => controls.some(other => other !== c && other.label === c.label)
    ? `${c.label} (${c.dataLabel})` : c.label;

  // Only one write at a time. The controls always reflect the last server-confirmed project.
  const apply = async (work: () => Promise<Project>) => {
    if (writing.current || readOnly) return;
    writing.current = true;
    setBusy(true);
    setSaved(false);
    let success = false;
    try {
      const result = await work();
      savedGap.current = result.eventColumns.continuityGap;
      onProject(result);
      setSaved(true);
      success = true;
    } catch (e) {
      toast.error(e);
      // A lost response can follow a successful field addition. Refresh before a retry.
      try {
        const current = await api.project();
        if (current.path === project.path) {
          savedGap.current = current.eventColumns.continuityGap;
          onProject(current);
        }
      } catch { /* keep showing the original failure */ }
    } finally {
      writing.current = false;
      setBusy(false);
      const next = afterWrite.current;
      afterWrite.current = undefined;
      if (success) next?.();
    }
  };

  const saveSetting = (key: string, value: unknown, onSaved?: () => void) => apply(async () => {
    const result = await api.setSetting(key, value, project.path);
    onSaved?.();
    return { ...project, ...result, eventColumns: key === "eventColumns" ? value as EventColumns : eventColumns };
  });
  const savePalette = (items: Palette["items"], single = palette.single, inactiveItems = palette.inactiveItems) =>
    saveSetting("palette", { items, single, inactiveItems });
  const toggleSpecies = (flag: string, checked: boolean) => {
    const items = palette.items.filter(i => i.flag !== flag);
    const inactive = (palette.inactiveItems ?? []).filter(i => i.flag !== flag);
    if (checked) {
      const prior = palette.inactiveItems?.find(i => i.flag === flag);
      const available = (key: string) => !items.some(i => i.key === key);
      const key = prior && (!prior.key || available(prior.key)) ? prior.key : digitKeys.find(available) ?? "";
      const counter = counters.find(c => c.dataLabel === prior?.counter)?.dataLabel ?? null;
      items.push({ ...prior, flag, counter, key });
    } else {
      const prior = palette.items.find(i => i.flag === flag);
      if (prior) inactive.push(prior);
    }
    return savePalette(items, palette.single, inactive);
  };
  const changeKey = (flag: string, key: string) => {
    const prior = palette.items.find(i => i.flag === flag)?.key ?? "";
    return savePalette(palette.items.map(i => {
      if (i.flag === flag) return { ...i, key };
      return key && i.key === key ? { ...i, key: prior } : i;
    }));
  };
  const saveEvent = (patch: Partial<EventColumns>) => saveSetting("eventColumns", { ...eventColumns, ...patch });
  const added = (result: Project & { templateUpdated: boolean }) => {
    if (!result.templateUpdated) toast.push("warning", t("settings.countersNoTemplate"));
    return result;
  };
  const addField = () => apply(async () => {
    const result = await api.addRecordField(fieldName.trim(), fieldKind, fieldKind === "FixedChoice" ? choiceLines : [], project.path);
    setFieldName("");
    setFieldChoices("");
    return added(result);
  });
  const addSpecies = () => apply(async () => {
    const result = await api.addSpecies(newName.trim(), false, lang === "ja" ? "の個数" : " count", project.path);
    setNewName("");
    return added(result);
  });
  const addCounter = (flag: string) => apply(async () =>
    added(await api.speciesCounters([flag], lang === "ja" ? "の個数" : " count", project.path)));
  const missingTimes = timingKeys.filter(key => missingEvents.includes(key));
  const addEventColumns = (keys: EventKey[]) => apply(async () =>
    added(await api.addEventColumns(keys, Object.fromEntries(keys.map(k => [k, t(`settings.eventField.${k}`)])), project.path)));

  const column = (key: EventKey) => {
    const types = key === "speciesName" ? ["Note", "MultiLine", "AlphaNumeric", "FixedChoice"]
      : key === "individual" || key === "exitFile" ? ["Note", "MultiLine", "AlphaNumeric"]
      : key === "startInside" || key === "endInside" ? ["Flag"]
      : ["Note", "MultiLine", "DecimalAny", "DecimalPositive", "IntegerAny", "IntegerPositive"];
    return <label key={key} className="field">{t(`settings.eventField.${key}`)}
      <select id={`ev-${key}`} value={eventColumns[key] ?? ""} onChange={e => e.target.value === "+create" ? addEventColumns([key]) : saveEvent({ [key]: e.target.value || null })}>
        <option value="">{t("settings.none")}</option>
        {missingEvents.includes(key) && <option value="+create">{t("settings.createTarget")}</option>}
        {controls.filter(c => types.includes(c.type)).map(c => {
          const inUse = active.some(item => item.flag === c.dataLabel || item.counter === c.dataLabel)
            || eventKeys.some(other => other !== key && eventColumns[other] === c.dataLabel);
          return <option key={c.dataLabel} value={c.dataLabel} disabled={inUse && eventColumns[key] !== c.dataLabel}>{nameOf(c)}</option>;
        })}
      </select>
    </label>;
  };
  // Escape and backdrop mousedown can dismiss the dialog before the input's blur event.
  // Complete the same validation and write for every way of leaving the field.
  const flushEdits = (next?: () => void) => {
    if (writing.current) {
      if (next) afterWrite.current = () => flushEditsRef.current(next);
      return;
    }
    const edit = pendingRename.current;
    if (edit && !readOnly) {
      const item = palette.items.find(i => i.flag === edit.flag);
      const control = flags.find(c => c.dataLabel === edit.flag);
      const name = edit.name.trim();
      const displayName = name && control && name !== nameOf(control) ? name : "";
      if (item && (buttonNames[edit.flag] ?? item.displayName ?? "") !== displayName) {
        afterWrite.current = next;
        void saveSetting("buttonNames", { ...buttonNames, [edit.flag]: displayName }, () => {
          pendingRename.current = null;
          setRenaming(null);
        });
        return;
      }
      pendingRename.current = null;
      setRenaming(null);
    }
    const input = gapInput.current;
    if (input && !readOnly) {
      const value = input.valueAsNumber;
      if (!Number.isFinite(value) || value < 0) {
        setInvalidGap(true);
        if (extraTargets.current) extraTargets.current.open = true;
        input.focus();
        return;
      }
      if (value !== savedGap.current) {
        afterWrite.current = next;
        void saveEvent({ continuityGap: value });
        return;
      }
    }
    next?.();
  };
  flushEditsRef.current = flushEdits;
  const changeTab = (next: Section) => flushEdits(() => {
    setSection(next);
    document.getElementById(`settings-tab-${next}`)?.focus();
  });
  const threshold = Number(project.settings.bboxThreshold ?? 0.2);
  const thresholds = Array.from(new Set([...Array.from({length: 21}, (_, i) => i / 20), threshold])).sort((a,b) => a-b);

  return <Dialog title={t("settings.title")} onClose={close} actions={<>
    <span className="settings-status" role="status">{busy ? t("top.saving") : saved ? t("top.saved") : ""}</span>
    <button className="btn main" onClick={() => close()}>{t("settings.close")}</button>
  </>}>
    <div className="settings-tabs" role="tablist" aria-label={t("settings.title")}>
      {sections.map((s, i) => <button type="button" role="tab" id={`settings-tab-${s}`} key={s} tabIndex={section === s ? 0 : -1}
        aria-controls={`settings-panel-${s}`} aria-selected={section === s} onClick={() => changeTab(s)}
        onKeyDown={e => {
          const offset = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
          if (offset) { e.preventDefault(); changeTab(sections[(i + offset + sections.length) % sections.length]); }
          if (e.key === "Home" || e.key === "End") { e.preventDefault(); changeTab(e.key === "Home" ? "fields" : "display"); }
        }}>{t(`settings.tab.${s}`)}</button>)}
    </div>
    <div role="tabpanel" id={`settings-panel-${section}`} aria-labelledby={`settings-tab-${section}`} className="settings-panel">
      {section === "fields" && <fieldset disabled={busy || readOnly}>
        <form className="settings-field-add" onSubmit={e => { e.preventDefault(); if (canAddField) void addField(); }}>
          <input aria-label={t("settings.fieldName")} placeholder={t("settings.fieldName")}
            value={fieldName} onChange={e => setFieldName(e.target.value)} />
          <select aria-label={t("settings.fieldKind")} value={fieldKind} onChange={e => setFieldKind(e.target.value as FieldKind)}>
            {fieldKinds.map(kind => <option key={kind} value={kind}>{t(`settings.kind.${kind}`)}</option>)}
          </select>
          {fieldKind === "FixedChoice" && <label className="field settings-choices">{t("settings.choiceLines")}
            <textarea rows={3} value={fieldChoices} onChange={e => setFieldChoices(e.target.value)} />
            {new Set(choiceLines).size !== choiceLines.length && <span role="alert">{t("settings.duplicateChoice")}</span>}
          </label>}
          <button className="btn" type="submit" disabled={!canAddField}>{t("settings.addField")}</button>
        </form>
        {recordFields.length > 0 && <table className="plain settings-fields">
          <thead><tr><th>{t("settings.fieldLabel")}</th><th>{t("settings.fieldKind")}</th><th>{t("settings.pinned")}</th></tr></thead>
          <tbody>{recordFields.map(c => {
            const pinned = pinnedFields.includes(c.dataLabel);
            const label = t("settings.pinField", {name: nameOf(c)});
            return <tr key={c.dataLabel}><th scope="row">{nameOf(c)}</th>
              <td>{fieldKinds.some(kind => kind === c.type) ? t(`settings.kind.${c.type}`) : t(`template.type.${c.type}`)}</td>
              <td><button className="settings-pin" type="button" title={label} aria-label={label} aria-pressed={pinned}
                onClick={() => saveSetting("pinnedFields", pinned ? pinnedFields.filter(f => f !== c.dataLabel) : [...pinnedFields, c.dataLabel])}>
                <svg viewBox="0 0 24 24" width="18" height="18" fill={pinned ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                  <path d="M8 3h8l-1 7 3 3v2H6v-2l3-3zM12 15v6"/>
                </svg>
              </button></td></tr>;
          })}</tbody>
        </table>}
      </fieldset>}
      {section === "species" && <fieldset disabled={busy}>
        {flags.length > 0 && <table className="plain settings-species"><thead><tr>
          <th>{t("settings.buttonField")}</th><th>{t("settings.key")}</th>
          {showCounts && <th>{t("settings.counter")}</th>}
        </tr></thead><tbody>
          {flags.map(c => {
            const item = active.find(i => i.flag === c.dataLabel);
            const prior = item ?? palette.inactiveItems?.find(i => i.flag === c.dataLabel);
            const name = (buttonNames[c.dataLabel] ?? prior?.displayName) || nameOf(c);
            return <tr key={c.dataLabel}><td><div className="settings-button-name" title={nameOf(c)}>
              <label><input type="checkbox" disabled={readOnly} checked={!!item} aria-label={name}
                onChange={e => toggleSpecies(c.dataLabel, e.target.checked)} />
                {renaming?.flag !== c.dataLabel && name}</label>
              {renaming?.flag === c.dataLabel
                ? <input autoFocus aria-label={t("settings.renameFor", { name })} value={renaming.name}
                    onFocus={e => e.target.select()} onChange={e => setRenaming({...renaming, name:e.target.value})}
                    onBlur={() => flushEdits()} onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }} />
                : item && !readOnly && <button type="button" className="settings-rename" aria-label={t("settings.renameFor", { name })}
                    title={t("settings.renameFor", { name })} onClick={() => setRenaming({flag:c.dataLabel, name})}>
                    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                      <path d="m4 16-1 5 5-1L20 8l-4-4zM14 6l4 4" />
                    </svg>
                  </button>}
            </div></td><td>
              <select disabled={readOnly || !item} value={item?.key ?? ""} aria-label={t("settings.keyFor", { name })}
                onChange={e => changeKey(c.dataLabel, e.target.value)}>
                <option value="">—</option>{digitKeys.map(k => <option key={k}>{k}</option>)}
              </select>
            </td>{showCounts && <td>
              <select disabled={readOnly || !item} aria-label={t("settings.counterFor", { name })} value={item?.counter ?? ""}
                onChange={e => {
                  const target = e.target.value;
                  if (target === "+") void addCounter(c.dataLabel);
                  else void savePalette(palette.items.map(i => i.flag === c.dataLabel ? {...i, counter:target || null} : i));
                }}>
                <option value="">{t("settings.none")}</option>
                {counters.map(n => <option key={n.dataLabel} value={n.dataLabel}>{nameOf(n)}</option>)}
                {!item?.counter && <option value="+">{t("settings.createCount")}</option>}
              </select>
            </td>}</tr>;
          })}
        </tbody></table>}
        <form className="settings-add" onSubmit={e => {e.preventDefault(); if (newName.trim()) void addSpecies();}}>
          <input disabled={readOnly} value={newName} placeholder={t("settings.newSpecies")} aria-label={t("settings.newSpecies")} onChange={e => setNewName(e.target.value)} />
          <button type="submit" className="btn" disabled={readOnly || !newName.trim()}>{t("settings.addSpecies")}</button>
        </form>
        <div className="settings-button-options">
          <label><input type="checkbox" disabled={readOnly} checked={palette.single} onChange={e => savePalette(palette.items, e.target.checked)} />{t("settings.single")}</label>
          {flags.length > 0 && <button className="btn text small" type="button" aria-expanded={showCounts} onClick={() => setShowCounts(!showCounts)}>
            <span aria-hidden="true">{showCounts ? "▾" : "▸"}</span> {t("settings.countSettings")}
          </button>}
        </div>
      </fieldset>}
      {section === "events" && <fieldset disabled={busy || readOnly}>
        {missingTimes.length > 0 && <button className="btn" onClick={() => addEventColumns(missingTimes)}>{t("settings.createTimes")}</button>}
        <div className="settings-columns">{timingKeys.map(column)}</div>
        <details ref={extraTargets} className="settings-options" onToggle={event => {
          if (!event.currentTarget.open) flushEdits();
        }}>
          <summary>{t("settings.extraTargets")}</summary>
          <div className="settings-event-options">
            <div className="settings-columns">{extraKeys.map(column)}</div>
            <label className="field">{t("settings.event.gap")}
              <input ref={gapInput} type="number" min={0} step="any" defaultValue={eventColumns.continuityGap}
                aria-invalid={invalidGap} aria-describedby={invalidGap ? "settings-gap-error" : undefined}
                onChange={() => setInvalidGap(false)}
                onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }}
                onBlur={() => flushEdits()} />
              {invalidGap && <span role="alert" id="settings-gap-error">{t("error.positive")}</span>}
            </label>
            {active.length > 0 && <label><input type="checkbox" checked={eventColumns.writeSpecies}
              onChange={e => saveEvent({writeSpecies: e.target.checked})} />{t("settings.event.writeSpecies")}</label>}
          </div>
        </details>
      </fieldset>}
      {section === "display" && <fieldset>
        <label className="field">{t("settings.language")}<select value={lang} onChange={e => setLang(e.target.value as "ja" | "en")}>
          <option value="ja">日本語</option><option value="en">English</option>
        </select></label>
        {project.hasRecognitions && <label className="field">{t("settings.bbox")}
          <select disabled={busy || readOnly} value={threshold} onChange={e => saveSetting("bboxThreshold", Number(e.target.value))}>
            {thresholds.map(n => <option key={n} value={n}>{Math.round(n * 100)}%</option>)}
          </select>
        </label>}
      </fieldset>}
    </div>
  </Dialog>;
}

export function RecognitionDialog({ info, project, onClose, onDone }: {
  info: Info; project: Project; onClose: () => void; onDone: () => void;
}) {
  const { t } = useI18n();
  const toast = useToast();
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    if (!selected) return;
    setBusy(true);
    try {
      const { report } = await api.importRecognitions(selected);
      toast.push("success", t("rec.done", { images: report.imagesMatched, detections: report.detectionsStored }));
      if (report.unmatchedCount) toast.push("warning", t("rec.unmatched", { count: report.unmatchedCount }));
      if (report.trimmedLowConfidence) toast.push("info", t("rec.trimmed", { count: report.trimmedLowConfidence }));
      if (report.skippedVideoWithoutRate) toast.push("warning", t("rec.videoNoRate", { count: report.skippedVideoWithoutRate }));
      onDone();
      onClose();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title={t("rec.title")} onClose={onClose} wide
            actions={<>
              <button className="btn" onClick={onClose}>{t("dialog.cancel")}</button>
              <button className="btn main" disabled={!selected || busy || project.readOnly} onClick={run}>{t("dialog.ok")}</button>
            </>}>
      <p style={{ margin: 0 }}>{t("rec.lead")}</p>
      <FileBrowser start={project.root} kinds={["json"]} places={info.startFolders} selected={selected}
                   onSelect={(f) => setSelected(f.path)} />
    </Dialog>
  );
}

export function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const rows: [string, string][] = [
    ["← / →", t("sc.prevNext")],
    [", / .", t("sc.frame")],
    ["Space", t("sc.play")],
    ["[ / ]", t("sc.speed")],
    ["C", t("sc.capture")],
    ["1 … 9, 0", t("sc.species")],
    ["S / E", t("sc.se")],
    ["Shift+S / Shift+E", t("sc.seShift")],
    ["G", t("sc.guides")],
    ["B", t("sc.bboxes")],
    ["A", t("sc.compare")],
    ["V", t("sc.view")],
    ["F", t("sc.fit")],
    ["D", t("sc.delete")],
    ["Ctrl+Z / Ctrl+Shift+Z", t("sc.undo")],
    ["?", t("sc.help")],
  ];
  return (
    <Dialog title={t("shortcuts.title")} onClose={onClose}
            actions={<button className="btn main" onClick={onClose}>{t("settings.close")}</button>}>
      <table className="plain">
        <tbody>{rows.map(([k, v]) => <tr key={k}><td><kbd>{k}</kbd></td><td>{v}</td></tr>)}</tbody>
      </table>
    </Dialog>
  );
}

/** Pick one option with the mouse or a number key (1-9). */
export function ChoiceDialog({ title, options, onDone }: {
  title: string; options: { value: string; label: string }[]; onDone: (value: string | null) => void;
}) {
  const { t } = useI18n();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const n = Number(e.key);
      if (Number.isInteger(n) && n >= 1 && n <= options.length) {
        e.preventDefault();
        e.stopPropagation();
        onDone(options[n - 1].value);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [options, onDone]);
  return (
    <Dialog title={title} onClose={() => onDone(null)}
            actions={<button className="btn" onClick={() => onDone(null)}>{t("dialog.cancel")}</button>}>
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {options.map((o, i) => (
          <button key={o.value} className="btn" style={{ justifyContent: "flex-start" }} onClick={() => onDone(o.value)}>
            {i < 9 && <kbd>{i + 1}</kbd>} {o.label}
          </button>
        ))}
      </div>
    </Dialog>
  );
}
