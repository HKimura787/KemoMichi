from unittest.mock import Mock

import pytest

from kemocore.timelapse.project import ProjectError
from kemoserver.blank_project import create_blank_project
from kemoserver.workspace import Workspace


def test_existing_template_or_data_is_preserved(tmp_path):
    for suffix in (".tdb", ".ddb", ".ddb.kemomichi"):
        existing = tmp_path / f"Inspection{suffix}"
        existing.write_bytes(b"previous")
        with pytest.raises(ProjectError):
            create_blank_project(tmp_path, "Inspection", Workspace(), Mock(), None)
        assert list(tmp_path.iterdir()) == [existing]
        assert existing.read_bytes() == b"previous"
        existing.unlink()


def test_failed_scan_leaves_media_folder_available_for_retry(tmp_path):
    def cancel(done, total):
        raise InterruptedError()

    with pytest.raises(InterruptedError):
        create_blank_project(tmp_path, "Inspection", Workspace(), Mock(), cancel)
    assert list(tmp_path.iterdir()) == []
    opened = Mock()
    result = create_blank_project(tmp_path, "Inspection", Workspace(), opened, None)
    assert result["files"] == 0
    opened.assert_called_once_with(tmp_path / "Inspection.ddb")
