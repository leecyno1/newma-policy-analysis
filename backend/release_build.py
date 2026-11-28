"""Package identity is recorded at build time, never inferred by the server."""
import json
import subprocess
from pathlib import Path


def source_release(backend, package_version):
    backend = Path(backend).resolve()
    unknown = {"projectId": "policy-analysis", "packageVersion": package_version,
               "sourceCommit": None, "sourceDirty": None}
    try:
        def git(*args):
            return subprocess.check_output(
                ["git", "-C", str(backend), *args], text=True,
                stderr=subprocess.DEVNULL, timeout=5).strip()

        # A copied backend must not inherit a containing Desk repository's HEAD.
        if backend.name == "backend" and Path(git("rev-parse", "--show-toplevel")).resolve() == backend.parent:
            return {**unknown, "sourceCommit": git("rev-parse", "HEAD"),
                    "sourceDirty": bool(git("status", "--porcelain", "--untracked-files=normal"))}
    except (OSError, subprocess.SubprocessError):
        pass
    embedded = backend / "newma_policy/_release.json"
    if not embedded.is_file():
        return unknown
    identity = json.loads(embedded.read_text("utf-8"))
    if not isinstance(identity, dict) or identity.get("projectId") != unknown["projectId"]:
        raise ValueError("Unexpected embedded release project")
    if identity.get("packageVersion") != package_version:
        raise ValueError("Embedded release version does not match the build")
    return {key: identity.get(key) for key in unknown}
