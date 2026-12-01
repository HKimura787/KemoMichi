import type { Project, RecentProject, ReviewPosition } from "./types";

const key = "kemomichi.recent";

export function readRecent(): RecentProject[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (!Array.isArray(raw)) return [];
    return raw.filter((r): r is RecentProject => !!r && typeof r.path === "string" && r.path !== ""
      && typeof r.name === "string" && typeof r.total === "number" && Number.isFinite(r.at)).slice(0, 6);
  } catch {
    return [];
  }
}

export function saveRecent(list: RecentProject[]) {
  try { localStorage.setItem(key, JSON.stringify(list)); } catch { /* Storage may be disabled. */ }
}

export function rememberProject(p: Project) {
  const entry = { path: p.path, name: p.name, total: p.total, at: Date.now(),
    readOnly: p.readOnly, position: p.settings.reviewPosition };
  saveRecent([entry, ...readRecent().filter((r) => r.path !== p.path)].slice(0, 6));
}

export function updateRecentPosition(path: string, position: ReviewPosition) {
  const rows = readRecent();
  const entry = rows.find((r) => r.path === path);
  if (entry) {
    entry.position = position;
    saveRecent(rows);
  }
}
