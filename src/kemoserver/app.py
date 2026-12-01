"""HTTP API for the KemoMichi web UI."""

from __future__ import annotations

import base64
from contextlib import contextmanager
import json
import shutil
import sqlite3
from tempfile import TemporaryDirectory
from typing import Literal
import tempfile
from pathlib import Path

from fastapi import Body, FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from starlette.background import BackgroundTask
from fastapi.staticfiles import StaticFiles

from kemocore import __version__, events, media
from kemocore.demo import create_demo_project
from kemocore.timelapse import constants as C
from kemocore.timelapse.create import create_data_file
from kemocore.timelapse.csv_export import export_csv
from kemocore.timelapse.project import ProjectError
from kemocore.timelapse.quick_fields import EVENT_FIELDS, free_key, species_labels, unique_label
from kemocore.timelapse.recognitions import import_recognitions
from kemocore.timelapse.template import ValueError_, make_data_label
from kemocore.timelapse.template_edit import (
    project_name, read_template, suggest_name, validate_controls, write_template_copy,
)

from .media_response import cached_file_response
from .recent import RecentProjects
from .security import BasicAuthMiddleware, ServerConfig
from .template_models import TemplateDraft
from .workspace import Jobs, Workspace

STATIC_DIR = Path(__file__).parent / "static"

MAX_CAPTURE_IMAGE_BYTES = 32 * 1024 * 1024  # 32 MiB, decoded size


def create_app(config: ServerConfig) -> FastAPI:
    app = FastAPI(title="KemoMichi", version=__version__)
    ws = Workspace()
    jobs = Jobs()
    recents = RecentProjects(config.desktop_directory) if config.desktop_directory else None
    sample = None
    app.state.workspace = ws
    app.state.jobs = jobs
    app.state.config = config

    @app.exception_handler(ProjectError)
    async def project_error(_request: Request, exc: ProjectError):
        return JSONResponse(status_code=400, content={"error": exc.key, "params": exc.params})

    @app.exception_handler(sqlite3.ProgrammingError)
    async def closed_project(_request: Request, exc: sqlite3.ProgrammingError):
        # A request that was still reading when the project was closed or switched.
        if "closed database" not in str(exc):
            raise exc
        return JSONResponse(status_code=409, content={"error": "error.noProject", "params": {}})

    @app.exception_handler(ValueError_)
    async def value_error(_request: Request, exc: ValueError_):
        return JSONResponse(status_code=422, content={"error": exc.key, "params": exc.params})

    def project():
        if ws.project is None:
            raise HTTPException(409, detail={"error": "error.noProject"})
        return ws.project

    def checked_path(text: str) -> Path:
        path = Path(text).expanduser()
        if not path.is_absolute() or not config.allowed(path):
            raise HTTPException(403, detail={"error": "error.pathNotAllowed", "params": {"path": text}})
        return path.resolve()

    def file_or_404(file_id: int) -> dict:
        row = project().file(file_id)
        if row is None:
            raise HTTPException(404, detail={"error": "error.fileNotFound"})
        return row

    # ---- app and browsing ------------------------------------------------------------------

    @app.get("/api/info")
    def info():
        return {
            "version": __version__,
            "serverMode": config.server_mode,
            "host": config.host,
            "startFolders": config.start_folders(),
            "ffmpeg": media.has_ffmpeg(),
            "desktopHistory": recents is not None,
            "projectOpen": ws.project is not None,
        }

    @app.get("/api/recent")
    def recent_projects():
        if recents is None:
            raise HTTPException(404)
        return recents.all()

    @app.delete("/api/recent")
    def forget_recent(path: str):
        if recents is None:
            raise HTTPException(404)
        recents.forget(path)
        return recents.all()

    def open_and_remember(path: Path, read_only: bool = False):
        with ws.lock:
            p = ws.open(path, read_only=read_only)
            if recents is not None:
                recents.remember(p, ws.sidecar.get("reviewPosition"))

    @app.get("/api/browse")
    def browse(path: str):
        folder = checked_path(path)
        selected = None
        if folder.is_file() and folder.suffix.lower() in (".ddb", ".tdb", ".json"):
            selected = {"name": folder.name, "path": str(folder), "kind": folder.suffix.lower()[1:]}
            folder = folder.parent
        if not folder.is_dir():
            raise HTTPException(404, detail={"error": "error.notFound", "params": {"path": path}})
        dirs, files = [], []
        try:
            entries = sorted(folder.iterdir(), key=lambda p: p.name.lower())
        except PermissionError:
            raise HTTPException(403, detail={"error": "error.permission", "params": {"path": path}})
        for entry in entries:
            if entry.name.startswith("."):
                continue
            try:
                if entry.is_dir():
                    dirs.append({"name": entry.name, "path": str(entry)})
                elif entry.suffix.lower() in (".ddb", ".tdb", ".json"):
                    files.append({"name": entry.name, "path": str(entry), "kind": entry.suffix.lower()[1:]})
            except OSError:
                continue
        parent = folder.parent if folder.parent != folder and config.allowed(folder.parent) else None
        return {"path": str(folder), "parent": str(parent) if parent else None, "dirs": dirs, "files": files,
                "selected": selected}

    # ---- project -----------------------------------------------------------------------------

    def pinned_fields(value):
        if not isinstance(value, list):
            return []
        return list(dict.fromkeys(label for label in value if isinstance(label, str) and label))

    def button_names(p, value):
        if not isinstance(value, dict):
            return {}
        flags = {control.data_label for control in p.controls if control.type == C.FLAG}
        return {flag: name for flag, name in value.items() if flag in flags and isinstance(name, str)}

    def project_settings(p):
        settings = ws.sidecar.all_settings()
        if "pinnedFields" in settings:
            settings["pinnedFields"] = pinned_fields(settings["pinnedFields"])
        settings["buttonNames"] = button_names(p, settings.get("buttonNames"))
        return settings

    def project_payload():
        p = project()
        payload = p.info()
        payload["settings"] = project_settings(p)
        payload["lockedColumns"] = sorted(events.locked_columns(ws.sidecar))
        payload["eventColumns"] = events.column_settings(ws.sidecar)
        payload["duplicates"] = {str(k): v for k, v in ws.sidecar.all_duplicates().items()}
        payload["categories"] = p.detection_categories()
        payload["folders"] = p.folders()
        template = p.find_template()
        payload["templatePath"] = str(template) if template else None
        payload.update(p.history_state())
        return payload

    @app.get("/api/project")
    def get_project():
        return project_payload()

    @app.post("/api/project/open")
    def open_project(path: str = Body(..., embed=True), readOnly: bool = Body(False, embed=True)):
        target = checked_path(path)
        if target.suffix.lower() == ".tdb":
            raise HTTPException(400, detail={"error": "error.openTemplate"})
        open_and_remember(target, read_only=readOnly)
        return project_payload()

    @app.post("/api/project/close")
    def close_project():
        ws.close()
        return {"ok": True}

    @app.get("/api/template")
    def get_template(path: str, folder: str):
        source = checked_path(path)
        root = checked_path(folder)
        if not root.is_dir():
            raise HTTPException(404, detail={"error": "error.notFound", "params": {"path": folder}})
        document = read_template(source)
        return {"path": str(source), "revision": document.revision,
                "controls": [control.to_dict() for control in document.controls],
                "suggestedName": suggest_name(root, source.stem)}

    def template_plan(folder: str, template: str, draft: TemplateDraft):
        root, source = checked_path(folder), checked_path(template)
        if not root.is_dir():
            raise HTTPException(404, detail={"error": "error.notFound", "params": {"path": folder}})
        document = read_template(source)
        if document.revision != draft.revision:
            raise HTTPException(409, detail={"error": "error.templateChanged"})
        controls = validate_controls([control.model_dump() for control in draft.controls], document)
        name = project_name(draft.name)
        local_template, ddb = root / f"{name}.tdb", root / f"{name}.ddb"
        if ddb.exists():
            raise HTTPException(409, detail={"error": "error.ddbExists", "params": {"path": str(ddb)}})
        if local_template.exists():
            raise HTTPException(409, detail={"error": "error.templateExists", "params": {"path": str(local_template)}})
        return source, local_template, ddb, controls

    @app.post("/api/template/validate")
    def validate_template(folder: str = Body(...), template: str = Body(...), draft: TemplateDraft = Body(...)):
        _source, local_template, ddb, controls = template_plan(folder, template, draft)
        return {"name": ddb.stem, "revision": draft.revision,
                "controls": [control.to_dict() for control in controls],
                "templatePath": str(local_template), "ddbPath": str(ddb)}

    @app.post("/api/project/sample")
    def sample_project():
        def work(progress):
            nonlocal sample
            with ws.lock:
                if sample is None:
                    # Use a private, app-owned location. A sample never writes into the user's survey.
                    directory = tempfile.TemporaryDirectory(prefix=".kemomichi-sample-",
                                                            dir=config.roots[0] if config.roots else None)
                    try:
                        ddb = create_demo_project(Path(directory.name))
                    except Exception:
                        directory.cleanup()
                        raise
                    sample = (directory, ddb)
                ws.open(sample[1])
                return {"path": str(sample[1])}
        return jobs.start("sample", work).to_dict()

    @app.post("/api/project/create")
    def create_project(folder: str = Body(..., embed=True), template: str | None = Body(None, embed=True),
                       demo: bool = Body(False, embed=True), draft: TemplateDraft | None = Body(None),
                       blank: bool = Body(False), name: str | None = Body(None)):
        root = checked_path(folder)
        if blank:
            from .blank_project import create_blank_project
            return jobs.start("create", lambda progress: create_blank_project(root, name, ws, open_and_remember, progress)).to_dict()
        if demo:
            def work(progress):
                ddb = create_demo_project(root)
                open_and_remember(ddb)
                return {"path": str(ddb)}
            return jobs.start("create", work).to_dict()
        if not template:
            raise HTTPException(400, detail={"error": "error.templateRequired"})
        if draft is not None:
            source, local_template, ddb, controls = template_plan(folder, template, draft)

            def reviewed_work(progress):
                # Serialize project creations and the final workspace switch in this server.
                with ws.lock:
                    wrote_template = wrote_ddb = False
                    try:
                        write_template_copy(source, local_template, controls, draft.revision)
                        wrote_template = True
                        count = create_data_file(ddb, local_template, progress)
                        wrote_ddb = True
                        open_and_remember(ddb)
                        return {"path": str(ddb), "files": count}
                    except Exception:
                        if wrote_ddb:
                            ddb.unlink(missing_ok=True)
                        if wrote_template:
                            local_template.unlink(missing_ok=True)
                        raise
            return jobs.start("create", reviewed_work).to_dict()
        template_path = checked_path(template)
        ddb = root / template_path.with_suffix(".ddb").name
        if ddb.exists():
            raise HTTPException(409, detail={"error": "error.ddbExists", "params": {"path": str(ddb)}})

        def work(progress):
            local_template = template_path
            if template_path.parent != root:
                local_template = root / template_path.name
                if not local_template.exists():
                    shutil.copy2(template_path, local_template)
            count = create_data_file(ddb, local_template, progress)
            open_and_remember(ddb)
            return {"path": str(ddb), "files": count}
        return jobs.start("create", work).to_dict()

    @app.get("/api/jobs/{job_id}")
    def job_status(job_id: str):
        job = jobs.get(job_id)
        if job is None:
            raise HTTPException(404, detail={"error": "error.notFound"})
        return job.to_dict()

    # ---- files ---------------------------------------------------------------------------

    def parse_filter(text: str | None) -> dict:
        if not text:
            return {}
        try:
            value = json.loads(text)
        except ValueError:
            raise HTTPException(400, detail={"error": "error.badFilter"})
        return value if isinstance(value, dict) else {}

    @app.get("/api/folders")
    def folders():
        return project().folders()

    def list_filter(text: str | None, records: bool = False) -> dict:
        """The UI's filter, without the rows KemoMichi duplicated for events: one stop per file."""
        flt = parse_filter(text)
        if not records and not flt.get("ids"):
            flt["excludeIds"] = list(ws.sidecar.all_duplicates())
        return flt

    @app.get("/api/files")
    def files(filter: str | None = None, offset: int = 0, limit: int = 200, records: bool = False):
        flt = list_filter(filter, records)
        p = project()
        return {"total": p.count(flt), "offset": offset, "rows": p.files(flt, offset, min(limit, 2000))}

    @app.get("/api/files/ids")
    def file_ids(filter: str | None = None, records: bool = False):
        return project().ids(list_filter(filter, records))

    @app.get("/api/files/tree")
    def file_tree(filter: str | None = None, records: bool = False):
        """The file tree of the left pane: one entry per file. `records` as for the list beside it:
        with it, a file only a duplicated row of which passes the filter is listed too."""
        p = project()
        editable = {control.data_label for control in editable_flags(p)}
        palette = ws.sidecar.get("palette") or palette_suggest()
        items = palette.get("items") if isinstance(palette, dict) else None
        flags = [item["flag"] for item in (items if isinstance(items, list) else [])
                 if isinstance(item, dict) and isinstance(item.get("flag"), str) and item["flag"] in editable]
        return p.tree(list_filter(filter, records), flags)

    @app.get("/api/files/{file_id}")
    def file_detail(file_id: int):
        p = project()
        row = file_or_404(file_id)
        row["detections"] = p.detections(file_id)
        row["markers"] = p.markers(file_id)
        row["fileRest"] = ws.sidecar.file_rest(file_id)
        same = p.same_file_ids(file_id)
        row["events"] = [events.describe(p, e) for e in ws.sidecar.events_touching(same[:1])]
        row["sameFileRows"] = same
        row["duplicateOf"] = ws.sidecar.all_duplicates().get(file_id)
        row["kind"] = "video" if media.is_video(p.media_path(row)) else "image"
        row["exists"] = p.media_path(row).exists()
        rec_info = p.file_records_info(file_id)
        row["recordIndex"] = rec_info["index"]
        row["recordTotal"] = rec_info["total"]
        return row

    @app.post("/api/files/{file_id}/duplicate")
    def duplicate_file(file_id: int):
        p = project()
        file_or_404(file_id)
        new_id = p.duplicate(file_id)
        return {
            "id": new_id,
            "row": p.file(new_id),
            "total": p.count({}),
        }

    @app.patch("/api/files")
    def update_files(ids: list[int] = Body(...), values: dict = Body(...)):
        with ws.lock:
            p = project()
            locked = events.locked_columns(ws.sidecar) & set(values)
            if locked:
                raise HTTPException(400, detail={"error": "error.lockedField", "params": {"field": sorted(locked)[0]}})
            with p.lock:
                batch = p.update(ids, values)
                changed = sorted({c.file_id for c in batch.changes})
                return {"changed": len(batch.changes), "rows": [p.file(i) for i in changed[:500]], **p.history_state()}

    def history(forward, expected_id):
        with ws.lock:
            p = project()
            with p.lock:
                try:
                    entry = (p.redo if forward else p.undo)(expected_id)
                except ProjectError as exc:
                    if exc.key == "error.historyChanged":
                        raise HTTPException(409, detail={"error": exc.key}) from exc
                    raise
                action = entry.action() if entry else None
                ids = action["fileIds"] if action else []
                result = {"action": action, "fileIds": ids, "rows": [p.file(i) for i in ids[:500]],
                          **p.history_state()}
                if action and action["kind"] != "edit":
                    result.update(event_result(None, ids))
                return result

    @app.post("/api/undo")
    def undo(expectedId: str | None = Body(None, embed=True)):
        return history(False, expectedId)

    @app.post("/api/redo")
    def redo(expectedId: str | None = Body(None, embed=True)):
        return history(True, expectedId)

    @app.put("/api/files/{file_id}/markers")
    def put_markers(file_id: int, dataLabel: str = Body(...), points: list[list[float]] = Body(...)):
        project().set_markers(file_id, dataLabel, points)
        return {"markers": project().markers(file_id)}

    # ---- media ---------------------------------------------------------------------------

    def media_file(file_id: int) -> Path:
        path = project().media_path(file_or_404(file_id))
        if not path.exists():
            raise HTTPException(404, detail={"error": "error.mediaMissing", "params": {"path": str(path)}})
        return path

    cache_headers = {"Cache-Control": "private, max-age=3600"}

    @app.get("/api/media/{file_id}/thumb")
    def thumb(file_id: int):
        path = media_file(file_id)
        if media.is_video(path):
            return cached_file_response(lambda: media.video_thumbnail(path), media_type="image/jpeg",
                                        headers=cache_headers)
        return cached_file_response(lambda: media.image_rendition(path, media.THUMB_SIZE),
                                    media_type="image/jpeg", headers=cache_headers)

    @app.get("/api/media/{file_id}/preview")
    def preview(file_id: int):
        path = media_file(file_id)
        if media.is_video(path):
            return thumb(file_id)
        return cached_file_response(lambda: media.image_rendition(path, media.PREVIEW_SIZE),
                                    media_type="image/jpeg", headers=cache_headers)

    @app.get("/api/media/{file_id}/original")
    def original(file_id: int):
        path = media_file(file_id)
        return FileResponse(path, headers=cache_headers)

    @app.get("/api/media/{file_id}/video")
    def video(file_id: int, format: str = "mp4"):
        path = media_file(file_id)
        container = "webm" if format == "webm" else "mp4"
        return cached_file_response(lambda: media.playable_video(path, container), media_type=f"video/{container}",
                                    headers=cache_headers, missing_status=415)

    @app.get("/api/media/{file_id}/video-info")
    def video_info(file_id: int):
        info = dict(media.video_info(media_file(file_id)))
        if info.get("available"):
            from fractions import Fraction
            tb = Fraction(info["timeBase"])
            info["frameTimes"] = [float(t * tb) for t in info.pop("frameTicks")]
        return info

    # ---- settings ------------------------------------------------------------------------

    @app.put("/api/review-position")
    def save_review_position(expectedPath: str = Body(...), fileId: int = Body(..., ge=1),
                             frame: int = Body(0, ge=0), filter: dict | None = Body(None),
                             view: str = Body("viewer"), ordinal: int | None = Body(None, ge=1),
                             visible: int | None = Body(None, ge=1)):
        with ws.lock:
            p = project()
            if str(p.path) != expectedPath:
                raise HTTPException(409, detail={"error": "error.projectChanged"})
            if p.file(fileId) is None:
                raise HTTPException(404, detail={"error": "error.fileNotFound"})
            if view not in ("viewer", "grid", "table"):
                raise HTTPException(422, detail={"error": "error.badSetting"})
            if p.read_only:
                return {"saved": False}
            position = {"fileId": fileId, "frame": frame, "filter": filter or {}, "view": view}
            if ordinal is not None and visible is not None and ordinal <= visible:
                position.update(ordinal=ordinal, visible=visible)
            ws.sidecar.set("reviewPosition", position)
            if recents is not None:
                recents.position(p.path, position)
            return {"saved": True}

    @contextmanager
    def settings_project(expected_path: str | None):
        with ws.lock:
            p = project()
            if expected_path is not None and str(p.path) != expected_path:
                raise HTTPException(409, detail={"error": "error.settingsProjectChanged"})
            p._ensure_writable()
            yield p

    @app.put("/api/settings/{key}")
    def put_setting(key: str, value=Body(..., embed=True),
                    expectedPath: str | None = Body(None)):
        with settings_project(expectedPath) as p:
            if key == "buttonNames" and (expectedPath is None or value != button_names(p, value)):
                raise HTTPException(422, detail={"error": "error.badSetting"})
            if key == "pinnedFields" and value != pinned_fields(value):
                raise HTTPException(422, detail={"error": "error.badSetting"})
            if key in (events.SETTINGS_KEY, "palette"):
                events.resync_all(p, ws.sidecar, setting=(key, value))
            else:
                ws.sidecar.set(key, value)
            return {"settings": project_settings(p), "lockedColumns": sorted(events.locked_columns(ws.sidecar))}

    def folder_settings(folder):
        guides, source = ws.sidecar.folder_setting_with_source(folder, "guides")
        return {"guides": guides, "guidesSource": source, "color": ws.sidecar.get_folder(folder, "color")}

    @app.get("/api/folder-settings")
    def get_folder_settings(folder: str = ""):
        with ws.lock:
            project()
            return folder_settings(folder)

    @app.put("/api/folder-settings")
    def put_folder_settings(folder: str = Body(...), key: str = Body(...), value=Body(None),
                            expectedPath: str | None = Body(None)):
        if key not in ("guides", "color"):
            raise HTTPException(400, detail={"error": "error.badSetting"})
        with settings_project(expectedPath):
            ws.sidecar.set_folder(folder, key, value)
            return folder_settings(folder)

    def editable_flags(p):
        locked = events.locked_columns(ws.sidecar)
        return [c for c in p.controls if c.type == C.FLAG and c.visible and c.data_label not in locked]

    @app.get("/api/palette/suggest")
    def palette_suggest():
        p = project()
        counters = [c for c in p.controls if c.type == C.COUNTER]
        items = []
        for i, flag in enumerate(editable_flags(p)):
            match = None
            names = {flag.data_label.lower() + s for s in ("count", "_count", "num", "number", "cnt", "n")}
            for counter in counters:
                if counter.data_label.lower() in names:
                    match = counter.data_label
                    break
            items.append({"flag": flag.data_label, "counter": match, "key": str(i + 1) if i < 9 else ""})
        return {"items": items, "single": False}

    @app.post("/api/template/species-counters")
    def species_counters(flags: list[str] = Body(...), labelSuffix: str = Body(" count"),
                         expectedPath: str | None = Body(None)):
        with settings_project(expectedPath) as p:
            taken = set(p.by_label)
            new = []
            for flag in flags:
                control = p.by_label.get(flag)
                if control is None or control.type != C.FLAG:
                    raise HTTPException(400, detail={"error": "error.unknownField", "params": {"field": flag}})
                data_label = make_data_label(f"{flag}Count", taken)
                taken.add(data_label)
                new.append({"type": C.COUNTER, "label": f"{control.label}{labelSuffix}", "dataLabel": data_label,
                            "flag": flag})
            template = p.find_template(strict=True)
            p.add_controls(new, template)
            palette = ws.sidecar.get("palette") or palette_suggest()
            by_flag = {n["flag"]: n["dataLabel"] for n in new}
            for item in palette.get("items", []):
                if item["flag"] in by_flag:
                    item["counter"] = by_flag[item["flag"]]
            ws.sidecar.set("palette", palette)
            result = project_payload()
            result["templateUpdated"] = template is not None
            return result

    @app.post("/api/template/record-field")
    def add_record_field(name: str = Body(...), kind: Literal["Note", "Counter", "DecimalAny", "Flag", "FixedChoice"] = Body(...),
                         choices: list[str] = Body(default_factory=list), expectedPath: str = Body(...)):
        with settings_project(expectedPath) as p:
            name = " ".join(name.split())
            if not name:
                raise HTTPException(422, detail={"error": "error.nameRequired"})
            if any(name.casefold() in (c.label.casefold(), c.data_label.casefold()) for c in p.controls):
                raise HTTPException(400, detail={"error": "error.duplicateField", "params": {"field": name}})
            values = [value.strip() for value in choices]
            if (kind == C.FIXED_CHOICE) != bool(values) or "" in values or len(values) != len(set(values)):
                raise HTTPException(422, detail={"error": "error.templateChoices"})
            # The visible name may be Japanese. A stable ASCII column name keeps Timelapse compatibility.
            base = make_data_label(name, set()) if name.isascii() else "Field"
            label = unique_label(base, set(p.columns) | set(p.by_label))
            added = {"type": kind, "label": name, "dataLabel": label, "choices": values}
            template = p.find_template(strict=True)
            with p.lock, ws.sidecar.lock:
                pins = pinned_fields(ws.sidecar.get("pinnedFields"))
                settings = {"pinnedFields": [*pins, label]}
                if kind in (C.FLAG, C.COUNTER) and ws.sidecar.get("palette") is None:
                    # Keep the existing inferred species/count associations when a regular field is added.
                    settings["palette"] = palette_suggest()
                p.add_controls([added], template, sidecar_path=ws.sidecar.path, settings=settings)
            return {**project_payload(), "templateUpdated": template is not None}

    @app.post("/api/template/species")
    def add_species(name: str = Body(...), counter: bool = Body(True), countSuffix: str = Body(" count"),
                    expectedPath: str | None = Body(None)):
        """A new species from nothing: a Flag field, its count field, and a place in the palette."""
        with settings_project(expectedPath) as p:
            name = " ".join(name.split())
            if not name:
                raise HTTPException(422, detail={"error": "error.nameRequired"})
            if any(c.label.casefold() == name.casefold() or c.data_label.casefold() == name.casefold()
                   for c in p.controls):
                raise HTTPException(400, detail={"error": "error.duplicateField", "params": {"field": name}})
            flag, count = species_labels(name, set(p.by_label), counter)
            new = [{"type": C.FLAG, "label": name, "dataLabel": flag}]
            if count:
                new.append({"type": C.COUNTER, "label": f"{name}{countSuffix}", "dataLabel": count})
            template = p.find_template(strict=True)
            p.add_controls(new, template)
            palette = ws.sidecar.get("palette")
            if not isinstance(palette, dict):
                palette = palette_suggest()
            # A palette edited by hand may hold anything: keep only what is a species entry.
            saved = palette.get("items")
            items = [i for i in (saved if isinstance(saved, list) else [])
                     if isinstance(i, dict) and isinstance(i.get("flag"), str) and i["flag"] != flag]
            items.append({"flag": flag, "counter": count, "key": free_key(items)})
            palette["items"] = items
            ws.sidecar.set("palette", palette)
            result = project_payload()
            result["templateUpdated"] = template is not None
            result["added"] = {"flag": flag, "counter": count}
            return result

    @app.post("/api/template/event-columns")
    def add_event_columns(labels: dict[str, str] = Body(default_factory=dict), keys: list[str] | None = Body(None),
                          expectedPath: str | None = Body(None)):
        """Create a field for stay-event values and point each value at its new field.

        `keys` names the values to create (what the settings screen shows as unset, saved or not);
        without it, every value whose saved field is missing gets one.
        """
        with settings_project(expectedPath) as p:
            current = events.column_settings(ws.sidecar)
            taken = set(p.by_label)
            new, chosen = [], {}
            unknown = [k for k in keys or [] if k not in EVENT_FIELDS]
            if unknown:
                raise HTTPException(400, detail={"error": "error.unknownField", "params": {"field": unknown[0]}})
            for key, (ctype, data_label, english) in EVENT_FIELDS.items():
                if (key not in keys) if keys is not None else (current[key] in p.by_label):
                    continue
                data_label = unique_label(data_label, taken)
                taken.add(data_label)
                chosen[key] = data_label
                new.append({"type": ctype, "label": (labels.get(key) or "").strip() or english,
                            "dataLabel": data_label, "default": C.FALSE if ctype == C.FLAG else ""})
            template = p.find_template(strict=True)
            if new:
                p.add_controls(new, template)
                ws.sidecar.set(events.SETTINGS_KEY, {**(ws.sidecar.get(events.SETTINGS_KEY) or {}), **chosen})
                events.resync_all(p, ws.sidecar)
            result = project_payload()
            result["templateUpdated"] = template is not None
            result["added"] = chosen
            return result

    # ---- recognitions and export ---------------------------------------------------------

    @app.post("/api/recognitions/import")
    def recognitions(path: str = Body(..., embed=True)):
        report = import_recognitions(project(), checked_path(path))
        return {"report": report.to_dict(), "categories": project().detection_categories()}

    @app.post("/api/export/csv")
    def export(target: str | None = Body(None, embed=True)):
        out = export_csv(project(), checked_path(target) if target else None, sidecar=ws.sidecar)
        return {"path": str(out)}

    @app.get("/api/export/csv")
    def download_csv():
        out = export_csv(project(), sidecar=ws.sidecar)
        return FileResponse(out, media_type="text/csv", filename=out.name)

    @app.get("/api/export/{kind}/download")
    def download_export(kind: Literal["csv", "events"], projectPath: str):
        directory = TemporaryDirectory(prefix="kemomichi-export-")
        try:
            with ws.lock:
                p = project()
                if projectPath != str(p.path):
                    raise HTTPException(409, detail={"error": "error.noProject"})
                filename = p.path.with_suffix(".csv").name if kind == "csv" else "KemoMichiEvents.csv"
                target = Path(directory.name) / filename
                if kind == "csv":
                    export_csv(p, target, sidecar=ws.sidecar)
                else:
                    events.export_events_csv(p, ws.sidecar, target)
            return FileResponse(target, media_type="text/csv", filename=filename,
                                background=BackgroundTask(directory.cleanup))
        except Exception:
            directory.cleanup()
            raise

    @app.post("/api/export/open-folder")
    def open_export_folder(projectPath: str = Body(..., embed=True)):
        if config.server_mode:
            raise HTTPException(403, detail={"error": "error.pathNotAllowed"})
        p = project()
        if projectPath != str(p.path):
            raise HTTPException(409, detail={"error": "error.noProject"})
        from .desktop import open_folder
        open_folder(p.root)
        return {"ok": True}

    @app.post("/api/capture")
    def capture(data: dict = Body(...)):
        p = project()
        p._ensure_writable()
        raw_b64 = data.get("image") or ""
        if "," in raw_b64:
            raw_b64 = raw_b64.split(",", 1)[1]
        if not raw_b64:
            raise HTTPException(422, detail={"error": "error.badImage"})
        # Base64 expands 3 bytes to 4 chars; reject oversized input before decoding it.
        max_b64_len = ((MAX_CAPTURE_IMAGE_BYTES + 2) // 3) * 4
        if len(raw_b64) > max_b64_len:
            raise HTTPException(413, detail={"error": "error.imageTooLarge"})
        try:
            image_bytes = base64.b64decode(raw_b64, validate=True)
        except ValueError:
            raise HTTPException(422, detail={"error": "error.badImage"})
        if not image_bytes:
            raise HTTPException(422, detail={"error": "error.badImage"})
        if len(image_bytes) > MAX_CAPTURE_IMAGE_BYTES:
            raise HTTPException(413, detail={"error": "error.imageTooLarge"})
        captures_dir = p.root / "captures"
        captures_dir.mkdir(parents=True, exist_ok=True)
        filename = data.get("filename") or "capture.jpg"
        safe_name = Path(filename).name
        if not safe_name.lower().endswith((".jpg", ".jpeg", ".png")):
            safe_name += ".jpg"
        target = captures_dir / safe_name
        stem = target.stem
        suffix = target.suffix
        counter = 1
        while target.exists():
            target = captures_dir / f"{stem}_{counter}{suffix}"
            counter += 1
        target.write_bytes(image_bytes)
        return {"path": str(target), "filename": target.name, "relative": f"captures/{target.name}"}

    # ---- REST events ---------------------------------------------------------------------

    def event_result(event: dict | None, file_ids: list[int], warning: str | None = None):
        p = project()
        changed = set()
        for fid in file_ids:
            if p.file(fid) is not None:
                changed.update(p.same_file_ids(fid))
        return {
            "event": events.describe(p, event) if event and ws.sidecar.event(event["id"]) else event,
            "open": [events.describe(p, e) for e in ws.sidecar.open_events()],
            "rows": [p.file(i) for i in sorted(changed) if p.file(i) is not None],
            "duplicates": {str(k): v for k, v in ws.sidecar.all_duplicates().items()},
            "warning": warning,
            **p.history_state(),
        }

    @app.get("/api/events")
    def list_events(open: bool = False):
        p = project()
        found = ws.sidecar.open_events() if open else ws.sidecar.events()
        return [events.describe(p, e) for e in found]

    @app.post("/api/events")
    def start_event(fileId: int = Body(...), frame: int | None = Body(None), inside: bool = Body(False),
                    species: str = Body(""), individual: str = Body("")):
        with ws.lock:
            event = events.start_event(project(), ws.sidecar, fileId, frame, inside, species, individual)
            return event_result(event, [event["start_file_id"]])

    @app.post("/api/events/{event_id}/end")
    def end_event(event_id: int, fileId: int = Body(...), frame: int | None = Body(None),
                  inside: bool = Body(False)):
        with ws.lock:
            existing = ws.sidecar.event(event_id)
            if existing is None:
                raise HTTPException(404, detail={"error": "error.notFound"})
            settings = events.column_settings(ws.sidecar)
            warning = events.continuity_warning(project(), existing["start_file_id"], fileId, settings["continuityGap"])
            event = events.end_event(project(), ws.sidecar, event_id, fileId, frame, inside)
            return event_result(event, [event["start_file_id"]], warning)

    @app.put("/api/events/{event_id}")
    def change_event(event_id: int, changes: dict = Body(...)):
        with ws.lock:
            if ws.sidecar.event(event_id) is None:
                raise HTTPException(404, detail={"error": "error.notFound"})
            before = ws.sidecar.event(event_id)
            event = events.update_event(project(), ws.sidecar, event_id, changes)
            return event_result(event, [before["start_file_id"], event["start_file_id"]])

    @app.delete("/api/events/{event_id}")
    def remove_event(event_id: int):
        with ws.lock:
            removed = events.delete_event(project(), ws.sidecar, event_id)
            if removed is None:
                raise HTTPException(404, detail={"error": "error.notFound"})
            return event_result(None, [removed["start_file_id"]])

    @app.post("/api/export/events")
    def export_events():
        return {"path": str(events.export_events_csv(project(), ws.sidecar))}

    # ---- web UI --------------------------------------------------------------------------

    if (STATIC_DIR / "index.html").exists():
        app.mount("/assets", StaticFiles(directory=STATIC_DIR / "assets"), name="assets")

        @app.get("/{path:path}", include_in_schema=False)
        def spa(path: str):
            candidate = STATIC_DIR / path
            if path and candidate.is_file() and STATIC_DIR in candidate.resolve().parents:
                return FileResponse(candidate)
            return FileResponse(STATIC_DIR / "index.html", headers={"Cache-Control": "no-store"})

    if config.open_path:
        target = config.open_path
        if target.is_dir():
            candidates = sorted(target.glob("*.ddb"))
            target = candidates[0] if candidates else None
        if target is not None:
            ws.open(target)

    if config.password:
        app.add_middleware(BasicAuthMiddleware, password=config.password)
    return app
