"""Inspect an existing policy database without initializing or migrating it."""
import sqlite3
from contextlib import closing
from pathlib import Path

from .store import SCHEMA


def inspect_state(database: Path) -> dict:
    if not database.is_file():
        return {"status": "missing", "dedicated": None, "counts": {}}
    try:
        # Derive the current table contract from the real schema, not a second schema copy.
        with closing(sqlite3.connect(":memory:")) as expected:
            expected.executescript(SCHEMA)
            required = {
                row[0]: {column[1] for column in expected.execute(f"PRAGMA table_info({row[0]})")}
                for row in expected.execute("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'policy_%'")
            }
        with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True, timeout=5)) as connection:
            tables = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            counts, missing = {}, []
            for table, columns in required.items():
                actual = {row[1] for row in connection.execute(f"PRAGMA table_info({table})")}
                if not columns <= actual:
                    missing.append(table)
                else:
                    counts[table] = connection.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
            return {"status": "incomplete" if missing else "ready",
                "dedicated": not any(name not in required and not name.startswith("sqlite_") for name in tables),
                "counts": counts, "missingTables": missing}
    except sqlite3.Error:
        return {"status": "unreadable", "dedicated": None, "counts": {}}
