"""Keep a REST edit and its Timelapse rows in one transaction and one undo step."""
from __future__ import annotations

import sqlite3
from contextlib import contextmanager
from copy import copy
from dataclasses import dataclass, field
from uuid import uuid4

from .sidecar import Sidecar
from .timelapse import constants as C
from .timelapse.project import TimelapseProject
from .timelapse.schema import q


class EventConnection(sqlite3.Connection):
    """The outer event transaction owns commit/rollback, including nested row updates."""

    def __exit__(self, *exc):
        return False


@contextmanager
def transaction(project: TimelapseProject, sidecar: Sidecar):
    project._ensure_writable()
    with project.lock, sidecar.lock:
        project._backup_if_needed()
        conn = sqlite3.connect(project.path, factory=EventConnection)
        try:
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA foreign_keys = ON")
            conn.execute("ATTACH DATABASE ? AS rest", (str(sidecar.path),))
            conn.execute("BEGIN IMMEDIATE")
            data, rest = copy(project), copy(sidecar)
            data.conn = rest.conn = conn
            rest.schema = "rest"
            yield data, rest
            conn.commit()
        finally:
            conn.close()  # rolls back if syncing either database failed


TABLES = [(C.DATA_TABLE, "Id"), (C.MARKERS_TABLE, "Id"), (C.DETECTIONS, "detectionID"),
          (C.DETECTIONS_VIDEO, "rowid"), ("rest.events", "id"),
          ("rest.duplicate_rows", "row_id")]


def snapshot(conn, source_id):
    """Read only this file's event-owned rows, preserving raw SQL values and stable IDs."""
    related = "SELECT ? UNION SELECT row_id FROM rest.duplicate_rows WHERE source_id = ?"
    duplicate_ids = "SELECT row_id FROM rest.duplicate_rows WHERE source_id = ?"
    captured = {}
    for table, key in TABLES:
        if table in (C.MARKERS_TABLE, C.DETECTIONS, C.DETECTIONS_VIDEO) and not conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone():
            captured[table] = {}
            continue
        if table == C.DETECTIONS:
            condition, params = f"Id IN ({duplicate_ids})", (source_id,)
        elif table == C.DETECTIONS_VIDEO:
            det_ids = f"SELECT detectionID FROM {C.DETECTIONS} WHERE Id IN ({duplicate_ids})"
            condition, params = f"detectionID IN ({det_ids})", (source_id,)
        elif table == "rest.events":
            condition, params = "start_file_id = ?", (source_id,)
        elif table == "rest.duplicate_rows":
            condition, params = "source_id = ?", (source_id,)
        else:
            condition, params = f"{key} IN ({related})", (source_id, source_id)
        columns = "rowid, *" if key == "rowid" else "*"
        rows = conn.execute(f"SELECT {columns} FROM {table} WHERE {condition}", params)
        captured[table] = {r[key]: dict(r) for r in rows}
    return captured


@dataclass
class RowChange:
    table: str
    key: str
    row_id: int
    before: dict | None
    after: dict | None

    def apply(self, conn, forward):
        old, new = (self.before, self.after) if forward else (self.after, self.before)
        if new is None:
            conn.execute(f"DELETE FROM {self.table} WHERE {self.key} = ?", (self.row_id,))
        elif old is None:
            columns = ", ".join(q(c) for c in new)
            marks = ", ".join("?" for _ in new)
            conn.execute(f"INSERT INTO {self.table} ({columns}) VALUES ({marks})", list(new.values()))
        else:
            columns = ", ".join(f"{q(c)} = ?" for c in new)
            conn.execute(f"UPDATE {self.table} SET {columns} WHERE {self.key} = ?", (*new.values(), self.row_id))


def difference(before, after):
    changes = []
    for table, key in TABLES:
        for row_id in sorted(before[table].keys() | after[table].keys()):
            old, new = before[table].get(row_id), after[table].get(row_id)
            if old == new:
                continue
            if old is not None and new is not None:
                changed = [c for c in old if old[c] != new[c]]
                old, new = {c: old[c] for c in changed}, {c: new[c] for c in changed}
            changes.append(RowChange(table, key, row_id, old, new))
    return changes


def projection_settings(sidecar):
    """Only settings which can affect the values written into a Timelapse row."""
    from .events import column_settings
    columns = column_settings(sidecar)
    columns.pop("continuityGap")
    palette = sidecar.get("palette") or {}
    fields = [(item["flag"], item.get("counter")) for item in palette.get("items", [])]
    return columns, fields


@dataclass
class EventEdit:
    sidecar: Sidecar
    kind: str
    event_id: int
    file_ids: list[int]
    source_id: int
    settings: tuple
    changes: list[RowChange]
    id: str = field(default_factory=lambda: uuid4().hex)

    def action(self):
        return {"id": self.id, "kind": self.kind, "eventId": self.event_id,
                "count": 1, "fileIds": self.file_ids}

    def apply(self, project, forward):
        with transaction(project, self.sidecar) as (data, rest):
            before = snapshot(data.conn, self.source_id)
            # Remove children first, then insert/update parents before their children.
            ordered = [c for c in reversed(self.changes) if (c.after if forward else c.before) is None]
            ordered.extend(c for c in self.changes if (c.after if forward else c.before) is not None)
            for change in ordered:
                if change.table == C.DATA_TABLE and (change.after if forward else change.before) is None:
                    # Markers can be added to a generated record after it was created.
                    data.delete_rows([change.row_id])
                else:
                    change.apply(data.conn, forward)
            if self.settings != projection_settings(rest):
                # A template/palette edit may have assigned new output columns since this action.
                from .events import sync_file
                sync_file(data, rest, self.source_id)
            after = snapshot(data.conn, self.source_id)
            inverse = difference(before, after) if forward else difference(after, before)
        # Capture late-added markers/detections on removed rows so reversing this step restores them.
        self.changes = inverse
