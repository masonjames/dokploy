#!/usr/bin/env python3
"""Runs sync-upstream.py against small throwaway repositories, without the pnpm checks."""
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import unittest.mock

# A __pycache__ would leave the checkout dirty, which the sync refuses.
sys.dont_write_bytecode = True
SCRIPT = Path(__file__).resolve().parent / "sync-upstream.py"
META = "apps/dokploy/drizzle/meta"


class SyncUpstream(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.upstream = self.root / "upstream"
        self.fork = self.root / "fork"

        self.git(self.root, "init", "-q", "-b", "canary", "upstream")
        self.configure(self.upstream)
        self.upstream_commit("v1.0.0", {"web.ts": "traefik\n", **self.migrations(0)})
        self.git(self.upstream, "tag", "v1.0.0")

        self.git(self.root, "clone", "-q", "--bare", "upstream", "origin")
        self.git(self.root, "clone", "-q", "origin", "fork")
        self.configure(self.fork)
        self.git(self.fork, "checkout", "-q", "-b", "mj/prod-caddy")
        self.commit(self.fork, "Add Caddy", {"web.ts": "caddy\n", f"{META}/0000_snapshot.json": self.snapshot(0, "caddy")})
        self.git(self.fork, "push", "-q", "origin", "mj/prod-caddy")

        spec = importlib.util.spec_from_file_location("sync_upstream", SCRIPT)
        self.sync = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.sync)
        self.sync.ROOT = self.fork
        self.sync.UPSTREAM_URL = str(self.upstream)
        self.sync.check = lambda: None

    def git(self, cwd, *args):
        return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()

    def configure(self, repo):
        self.git(repo, "config", "user.name", "Test")
        self.git(repo, "config", "user.email", "test@example.com")

    def commit(self, repo, message, files):
        for name, text in files.items():
            path = repo / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
        self.git(repo, "add", "-A")
        self.git(repo, "commit", "-q", "-m", message)
        return self.git(repo, "rev-parse", "HEAD")

    def upstream_commit(self, version, files):
        package = json.dumps({"version": version})
        return self.commit(self.upstream, f"Upstream {version}", {"apps/dokploy/package.json": package, **files})

    def snapshot(self, number, *extra):
        columns = {name: {"type": "text"} for name in (*(f"c{n}" for n in range(number + 1)), *extra)}
        return json.dumps({"id": str(number), "tables": {"server": {"columns": columns}}}, indent=2)

    def migrations(self, last):
        entries = [{"idx": n, "tag": f"{n:04}_m", "when": n} for n in range(last + 1)]
        return {
            f"{META}/_journal.json": json.dumps({"entries": entries}),
            f"{META}/{last:04}_snapshot.json": self.snapshot(last),
        }

    def run_sync(self, *args):
        """Returns the output, with the exit message if the script stopped."""
        output = io.StringIO()
        with contextlib.redirect_stdout(output), unittest.mock.patch("sys.argv", ["sync-upstream.py", *args]):
            try:
                self.sync.main()
            except SystemExit as stop:
                output.write(str(stop.code))
        return output.getvalue()

    def columns(self, number):
        return set(json.loads((self.fork / f"{META}/{number:04}_snapshot.json").read_text())["tables"]["server"]["columns"])

    def test_new_migrations_keep_the_fork_columns(self):
        self.upstream_commit("v1.0.0", self.migrations(1))
        self.assertIn("passes the checks", self.run_sync("canary"))
        self.assertEqual(self.columns(1), {"c0", "c1", "caddy"})

    def test_a_conflict_is_listed_and_the_same_command_continues(self):
        self.upstream_commit("v1.0.0", {"web.ts": "traefik 2\n"})
        self.assertIn("conflicts in 1 files:\n  web.ts", self.run_sync("canary", "--push"))
        self.assertIn("Commit or stash", self.run_sync("canary", "--push"))
        self.commit(self.fork, "Merge upstream canary", {"web.ts": "caddy 2\n"})
        self.assertIn("Pushed mj/canary", self.run_sync("canary", "--push"))

    def test_proprietary_files_stay_out(self):
        for text in ("added\n", "changed\n"):
            head = self.upstream_commit("v1.0.0", {"src/proprietary/sso.ts": text})
            self.assertIn("passes the checks", self.run_sync("canary"))
            self.assertFalse((self.fork / "src/proprietary").exists())
            self.assertEqual(self.git(self.fork, "merge-base", "HEAD", head), head)

    def test_a_release_reuses_the_sync_but_not_later_canary_code(self):
        self.upstream_commit("v1.1.0", {"web.ts": "traefik 2\n"})
        self.git(self.upstream, "tag", "v1.1.0")
        self.git(self.upstream, "tag", "v1.1.1-beta.1")
        self.run_sync("canary", "--push")
        resolved = self.commit(self.fork, "Merge upstream canary", {"web.ts": "caddy 2\n"})
        self.run_sync("canary", "--push")
        self.upstream_commit("v1.1.0", {"unreleased.ts": "later\n"})
        self.run_sync("canary", "--push")

        self.assertIn("mj/release-v1.1.0 contains upstream v1.1.0", self.run_sync("release"))
        self.assertEqual((self.fork / "web.ts").read_text(), "caddy 2\n")
        self.assertFalse((self.fork / "unreleased.ts").exists())
        self.assertEqual(self.git(self.fork, "merge-base", "HEAD", resolved), resolved)

    def test_status_lists_only_stable_releases_the_fork_lacks(self):
        self.upstream_commit("v1.1.0", {})
        self.git(self.upstream, "tag", "v1.1.0")
        self.git(self.upstream, "tag", "v1.2.0-beta.1")
        status = self.run_sync("status")
        self.assertIn("1 commits behind", status)
        self.assertEqual(status.count("new release"), 1)
        self.assertIn("new release v1.1.0", status)


if __name__ == "__main__":
    unittest.main()
