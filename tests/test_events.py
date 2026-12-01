import csv
import sqlite3

import pytest

from conftest import needs_ffmpeg

from kemocore import events
from kemocore.sidecar import Sidecar
from kemocore.timelapse.project import ProjectError, TimelapseProject
from kemocore.timelapse.recognitions import DETECTIONS_SQL, DETECTIONS_VIDEO_SQL

COLUMNS = {"speciesName": "SpeciesName", "individual": "Individual", "entry": "EntrySec", "exit": "ExitSec", "exitFile": "ExitFile", "startInside": "InsideAtStart",
           "endInside": "InsideAtEnd", "duration": "StayDuration"}
PALETTE = {"items": [{"flag": f"Species{x}", "counter": f"Species{x}Count", "key": str(i + 1)}
                     for i, x in enumerate("ABCD")], "single": False}


def setup(demo):
    project = TimelapseProject(demo)
    sidecar = Sidecar(demo)
    sidecar.set(events.SETTINGS_KEY, COLUMNS)
    sidecar.set("palette", PALETTE)
    return project, sidecar


@needs_ffmpeg
def test_event_within_one_video_is_exact(demo):
    project, sidecar = setup(demo)
    video = project.ids({"text": "VID_0001"})[0]
    event = events.start_event(project, sidecar, video, 3, False, "SpeciesB")
    events.end_event(project, sidecar, event["id"], video, 33, False)
    values = project.file(video)["values"]
    # 30 frames at 30000/1001 fps is exactly 1.001 s.
    assert (values["EntrySec"], values["ExitSec"], values["StayDuration"]) == ("0.1001", "1.1011", "1.001")
    assert values["ExitFile"] == "VID_0001.MP4"
    assert values["SpeciesB"] == "true" and values["SpeciesBCount"] == "1" and values["SpeciesA"] == "false"


def test_event_across_files_records_exit_file(demo):
    project, sidecar = setup(demo)
    event = events.start_event(project, sidecar, 1, None, False, "SpeciesA")
    assert project.file(1)["values"]["ExitFile"] == ""  # still open
    assert [e["id"] for e in sidecar.open_events()] == [event["id"]]
    events.end_event(project, sidecar, event["id"], 3, None, False)
    values = project.file(1)["values"]
    assert values["ExitFile"] == "IMG_0003.JPG" and values["EntrySec"] == "0" and values["ExitSec"] == "0"
    # Across files: (T_end + exit) - (T_start + entry). Images: entry = exit = 0, T differs by 2 x 37 min 2 s.
    assert values["StayDuration"] == str(2 * 37 * 60 + 2)
    info = events.describe(project, sidecar.event(event["id"]))
    assert info["durationSeconds"] == str(2 * 37 * 60 + 2) and not info["sameFile"]
    assert sidecar.open_events() == []
    # The end file's own row is not changed: the event belongs to the row where it starts.
    assert project.file(3)["values"]["ExitFile"] == ""


def test_unobserved_entry_and_exit(demo):
    project, sidecar = setup(demo)
    event = events.start_event(project, sidecar, 1, None, True, "SpeciesA")
    events.end_event(project, sidecar, event["id"], 2, None, True)
    values = project.file(1)["values"]
    assert values["InsideAtStart"] == "true" and values["InsideAtEnd"] == "true"
    assert values["EntrySec"] == "" and values["ExitSec"] == "" and values["ExitFile"] == ""


def test_several_events_in_one_file_get_one_row_each(demo):
    project, sidecar = setup(demo)
    before = len(project.same_file_ids(1))
    first = events.start_event(project, sidecar, 1, None, False, "SpeciesA")
    second = events.start_event(project, sidecar, 1, None, False, "SpeciesC")
    rows = project.same_file_ids(1)
    assert len(rows) == before + 1 and sidecar.duplicates_of(1) == rows[1:]
    species = sorted((project.file(r)["values"]["SpeciesA"], project.file(r)["values"]["SpeciesC"]) for r in rows)
    assert species == [("false", "true"), ("true", "false")]
    # A duplicate is the same file: the event attaches to the original row whichever one is used.
    third = events.start_event(project, sidecar, rows[1], None, True, "SpeciesD")
    assert third["start_file_id"] == 1 and len(project.same_file_ids(1)) == before + 2
    for e in (second, third):
        events.delete_event(project, sidecar, e["id"])
    assert project.same_file_ids(1) == [1] and sidecar.duplicates_of(1) == []
    events.delete_event(project, sidecar, first["id"])
    assert project.file(1)["values"]["SpeciesA"] == "true"  # last state is kept; only event fields clear
    assert project.file(1)["values"]["ExitFile"] == ""


def test_record_and_event_history_in_order(demo):
    project, sidecar = setup(demo)
    project.update([1, 2], {"SpeciesB": "true", "SpeciesBCount": 4})
    before = project.file(1)
    event = events.start_event(project, sidecar, 1, None, False, "SpeciesA")
    events.end_event(project, sidecar, event["id"], 2, None, False)
    events.update_event(project, sidecar, event["id"], {"individual": "A"})
    events.update_event(project, sidecar, event["id"], {"reopen": True})
    events.delete_event(project, sidecar, event["id"])
    assert project.undo().action()["kind"] == "delete"
    assert sidecar.event(event["id"])["open"]
    assert project.undo().action()["kind"] == "reopen"
    assert project.file(1)["values"]["ExitFile"] == "IMG_0002.JPG"
    assert project.undo().action()["kind"] == "update"
    assert sidecar.event(event["id"])["individual"] == event["individual"]
    assert project.undo().action()["kind"] == "end"
    assert sidecar.event(event["id"])["open"]
    assert project.undo().action()["kind"] == "start"
    assert sidecar.events() == []
    assert project.file(1) == before
    edit = project.undo().action()
    assert (edit["kind"], edit["count"], edit["fileIds"]) == ("edit", 2, [1, 2])
    assert project.file(2)["values"]["SpeciesBCount"] == "0"
    for kind in ("edit", "start", "end", "update", "reopen", "delete"):
        assert project.redo().action()["kind"] == kind
    assert sidecar.events() == []
    project.undo()
    project.update([1], {"Note": "another edit"})
    assert project.redo() is None


def test_undo_duplicate_preserves_id_user_fields_and_markers(demo):
    project, sidecar = setup(demo)
    events.start_event(project, sidecar, 1, None, False, "SpeciesA")
    second = events.start_event(project, sidecar, 1, None, False, "SpeciesC")
    duplicate, = sidecar.duplicates_of(1)
    project.update([duplicate], {"Note": "observed"})
    project.set_markers(duplicate, "SpeciesCCount", [[0.25, 0.5]])
    events.delete_event(project, sidecar, second["id"])
    assert project.file(duplicate) is None
    project.undo()
    assert sidecar.duplicates_of(1) == [duplicate]
    assert project.file(duplicate)["values"]["Note"] == "observed"
    assert project.markers(duplicate)["SpeciesCCount"] == [[0.25, 0.5]]
    project.undo()
    assert project.file(duplicate)["values"]["Note"] == ""
    project.redo()
    project.redo()
    assert project.file(duplicate) is None


def test_replaying_creation_preserves_later_detections_and_markers(demo):
    project, sidecar = setup(demo)
    events.start_event(project, sidecar, 1, None, False, "SpeciesA")
    events.start_event(project, sidecar, 1, None, False, "SpeciesC")
    duplicate, = sidecar.duplicates_of(1)
    project.set_markers(duplicate, "SpeciesCCount", [[0.25, 0.5]])
    with project.conn:
        project.conn.execute(DETECTIONS_SQL.replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS "))
        project.conn.execute(DETECTIONS_VIDEO_SQL.replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS "))
        detection = project.conn.execute(
            "INSERT INTO Detections (category, conf, bbox, Id) VALUES ('3', 0.8, '0.1,0.2,0.3,0.4', ?)",
            (duplicate,)).lastrowid
        project.conn.execute("INSERT INTO DetectionsVideo VALUES (3, 25, ?)", (detection,))
    project.undo()
    assert project.file(duplicate) is None
    assert project.conn.execute("SELECT COUNT(*) FROM Detections WHERE Id=?", (duplicate,)).fetchone()[0] == 0
    project.redo()
    assert project.markers(duplicate)["SpeciesCCount"] == [[0.25, 0.5]]
    assert project.conn.execute("SELECT Id FROM Detections WHERE detectionID=?", (detection,)).fetchone()[0] == duplicate
    assert project.conn.execute("SELECT frame_number FROM DetectionsVideo WHERE detectionID=?", (detection,)).fetchone()[0] == 3


def test_failed_event_leaves_both_databases_and_history_unchanged(demo, monkeypatch):
    project, sidecar = setup(demo)
    original = project.file(1)
    undo = project.history_state()
    sync = events.sync_file
    def fail_after_sync(data, rest, source):
        sync(data, rest, source)
        raise RuntimeError("write failed")
    monkeypatch.setattr(events, "sync_file", fail_after_sync)
    with pytest.raises(RuntimeError, match="write failed"):
        events.start_event(project, sidecar, 1, None, False, "SpeciesA")
    assert project.file(1) == original
    assert sidecar.events() == []
    assert project.history_state() == undo


def test_invalid_frame_edit_preserves_saved_event_and_history(demo):
    project, sidecar = setup(demo)
    video = project.ids({"text": "VID_0001"})
    if not video:
        pytest.skip("demo has no video")
    event = events.start_event(project, sidecar, video[0], 3, False)
    saved = events.end_event(project, sidecar, event["id"], video[0], 6, False)
    undo = project.history_state()
    with pytest.raises(ProjectError, match="event.endBeforeStart"):
        events.update_event(project, sidecar, event["id"], {"end_frame": 1})
    assert sidecar.event(event["id"]) == saved
    assert project.history_state() == undo


def test_continuity_warnings(demo):
    project, sidecar = setup(demo)
    other_camera = project.ids({"folder": "CamB"})[0]
    assert events.continuity_warning(project, 1, other_camera, 120) == "event.warnOtherCamera"
    assert events.continuity_warning(project, 3, 1, 120) == "event.warnBefore"
    assert events.continuity_warning(project, 1, 2, 120) == "event.warnGap"  # 37 minutes apart
    assert events.continuity_warning(project, 1, 2, 3600) is None


def test_export_events_csv(demo):
    project, sidecar = setup(demo)
    a = events.start_event(project, sidecar, 1, None, True, "SpeciesA", "1")
    events.end_event(project, sidecar, a["id"], 2, None, False)
    events.start_event(project, sidecar, 4, None, False, "SpeciesB")
    path = events.export_events_csv(project, sidecar)
    raw = path.read_bytes()
    assert raw.startswith(b"\xef\xbb\xbf") and b"\r\n" in raw
    rows = list(csv.DictReader(raw.decode("utf-8-sig").splitlines()))
    assert [r["Species"] for r in rows] == ["SpeciesA", "SpeciesB"]
    assert rows[0]["AlreadyInsideAtStart"] == "true" and rows[0]["EndFile"] == "IMG_0002.JPG"
    assert rows[1]["Open"] == "true"


def test_old_intervals_become_events(demo):
    path = demo.with_name(demo.name + ".kemomichi")
    path.unlink()  # the demo ships a current sidecar; this test needs a version 1 one
    conn = sqlite3.connect(path)
    conn.executescript("""
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
        INSERT INTO meta VALUES ('schema_version', '1');
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO settings VALUES ('restColumns', '{"start": "EntrySec", "end": "ExitSec", "duration": "StayDuration"}');
        CREATE TABLE intervals (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, file_id INTEGER NOT NULL,
            start_frame INTEGER, end_frame INTEGER, start_file_id INTEGER, end_file_id INTEGER, start_seconds TEXT,
            end_seconds TEXT, duration_seconds TEXT, individual TEXT NOT NULL DEFAULT '',
            species TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL);
        INSERT INTO intervals (kind, file_id, start_frame, end_frame, created_at, updated_at)
            VALUES ('video', 14, 3, 33, 'x', 'x');
    """)
    conn.commit()
    conn.close()
    sidecar = Sidecar(demo)
    migrated = sidecar.events()
    assert len(migrated) == 1 and migrated[0]["start_file_id"] == 14 and migrated[0]["end_frame"] == 33
    assert sidecar.get(events.SETTINGS_KEY)["entry"] == "EntrySec"


@needs_ffmpeg
def test_overlapping_events_in_one_video(demo):
    """Male A stays frames 1-4 and female B frames 3-6 of the same video: two events, two rows."""
    project, sidecar = setup(demo)
    video = project.ids({"text": "VID_0001"})[0]
    a = events.start_event(project, sidecar, video, 1, False, "SpeciesA")
    b = events.start_event(project, sidecar, video, 3, False, "SpeciesA")
    assert {e["id"] for e in sidecar.open_events()} == {a["id"], b["id"]}
    events.end_event(project, sidecar, a["id"], video, 4, False)
    events.end_event(project, sidecar, b["id"], video, 6, False)
    rows = [project.file(r)["values"] for r in project.same_file_ids(video)]
    # Individuals are numbered automatically across the project.
    assert [(r["Individual"], r["EntrySec"], r["ExitSec"], r["StayDuration"]) for r in rows] == [
        ("1", "0.033367", "0.133467", "0.1001"),
        ("2", "0.1001", "0.2002", "0.1001"),
    ]
    assert all(r["SpeciesA"] == "true" and r["SpeciesName"] == "SpeciesA" and r["ExitFile"] == "VID_0001.MP4"
               for r in rows)


def test_individual_numbers_are_never_reused(demo):
    project, sidecar = setup(demo)
    first = events.start_event(project, sidecar, 1, None, False, "SpeciesA")
    second = events.start_event(project, sidecar, 2, None, False, "SpeciesB")
    events.delete_event(project, sidecar, second["id"])
    third = events.start_event(project, sidecar, 3, None, False, "SpeciesB")
    named = events.start_event(project, sidecar, 4, None, False, "SpeciesB", "male A")
    assert (first["individual"], third["individual"], named["individual"]) == ("1", "3", "male A")
    assert project.file(3)["values"]["SpeciesName"] == "SpeciesB"


def test_redo_after_mapping_change_writes_current_output_columns(demo):
    project, sidecar = setup(demo)
    event = events.start_event(project, sidecar, 1, None, False, "SpeciesA")
    project.undo()
    sidecar.set(events.SETTINGS_KEY, {**COLUMNS, "individual": "Note"})
    events.resync_all(project, sidecar)
    project.redo()
    assert sidecar.event(event["id"])["individual"] == "1"
    assert project.file(1)["values"]["Note"] == "1"
    project.undo()
    assert sidecar.events() == []
    assert project.file(1)["values"]["Note"] == ""
