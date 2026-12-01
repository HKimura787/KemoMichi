"""Local launcher history. The random HTTP port is deliberately independent of this store."""
import json
import sqlite3
import time
from contextlib import closing
from pathlib import Path


class RecentProjects:
    def __init__(self, directory: Path):
        self.path = directory / "recent.sqlite"
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("""CREATE TABLE IF NOT EXISTS recent (
                path TEXT PRIMARY KEY, name TEXT NOT NULL, total INTEGER NOT NULL,
                opened INTEGER NOT NULL, read_only INTEGER NOT NULL, position TEXT)""")

    def all(self):
        with closing(sqlite3.connect(self.path)) as db:
            rows = db.execute("SELECT path,name,total,opened,read_only,position FROM recent ORDER BY opened DESC")
            return [dict(path=path, name=name, total=total, at=at, readOnly=bool(ro),
                         position=json.loads(position) if position else None)
                    for path, name, total, at, ro, position in rows]

    def remember(self, project, position):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("""INSERT OR REPLACE INTO recent VALUES (?, ?, ?, ?, ?, ?)""",
                       (str(project.path), project.path.name, project.count({}), time.time_ns() // 1_000_000,
                        project.read_only, json.dumps(position)))
            db.execute("DELETE FROM recent WHERE path NOT IN (SELECT path FROM recent ORDER BY opened DESC LIMIT 6)")

    def position(self, path, position):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("UPDATE recent SET position=? WHERE path=?", (json.dumps(position), str(path)))

    def forget(self, path):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("DELETE FROM recent WHERE path=?", (path,))
