"""Embed one identity in both sdist and wheel without modifying source files."""
import json
import runpy
from pathlib import Path
from tempfile import TemporaryDirectory

from hatchling.builders.hooks.plugin.interface import BuildHookInterface


class ReleaseBuildHook(BuildHookInterface):
    def initialize(self, version, build_data):
        root = Path(self.root)
        source_release = runpy.run_path(str(root / "release_build.py"))["source_release"]
        identity = source_release(root, self.metadata.version)
        self.release_dir = TemporaryDirectory(prefix="newma-policy-release-")
        artifact = Path(self.release_dir.name) / "_release.json"
        artifact.write_text(json.dumps(identity), "utf-8")
        build_data["force_include"][str(artifact)] = "newma_policy/_release.json"

    def finalize(self, version, build_data, artifact_path):
        self.release_dir.cleanup()
