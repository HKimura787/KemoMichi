"""Start a project from a media folder without a user-supplied template."""

from contextlib import ExitStack
from pathlib import Path
from uuid import uuid4

from kemocore.sidecar import sidecar_path
from kemocore.timelapse.create import create_data_file, create_template
from kemocore.timelapse.project import ProjectError
from kemocore.timelapse.template_edit import project_name


def create_blank_project(root: Path, name: str | None, ws, open_project, progress):
    stem = project_name(name or "")
    template = root / f"{stem}.tdb"
    data = root / f"{stem}.ddb"
    if not root.is_dir():
        raise ProjectError("error.notFound", path=str(root))
    with ws.lock, ExitStack() as temporary:
        if sidecar_path(data).exists():
            raise ProjectError("error.ddbExists", path=str(sidecar_path(data)))
        # Reserve both names exclusively, including on volumes without hard links.
        with ExitStack() as incomplete:
            for target, error in [(template, "error.templateExists"), (data, "error.ddbExists")]:
                try:
                    target.touch(exist_ok=False)
                except FileExistsError as exc:
                    raise ProjectError(error, path=str(target)) from exc
                incomplete.callback(target.unlink, missing_ok=True)
            # The scanner resolves media relative to the data file's parent.
            prefix = f".kemomichi-{uuid4().hex}"
            staged_template = root / f"{prefix}.tdb"
            staged_data = root / f"{prefix}.ddb"
            for path in (staged_template, staged_data):
                temporary.callback(path.unlink, missing_ok=True)
            create_template(staged_template)
            count = create_data_file(staged_data, staged_template, progress)
            staged_template.replace(template)
            staged_data.replace(data)
            incomplete.pop_all()
        open_project(data)
    return {"path": str(data), "files": count}
