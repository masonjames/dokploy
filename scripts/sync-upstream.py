#!/usr/bin/env python3
"""Keep the fork ready for the next upstream Dokploy release.

    status         what upstream has that the fork does not
    canary         merge upstream canary into mj/canary, so conflicts surface early
    release [TAG]  prepare a release tag (default: the newest) for mj/prod-caddy

canary and release stop on a conflict or a failed check. Fix it, commit, and run
the same command again. With --push the branch is pushed, and release also opens
a pull request. Nothing here pushes to mj/prod-caddy or deploys.

See docs/operations/upstream-sync.md.
"""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
UPSTREAM_URL = "https://github.com/Dokploy/dokploy.git"
FORK = "masonjames/dokploy-caddy"
CANARY = "refs/sync/canary"
PROD = "origin/mj/prod-caddy"
SYNC_BRANCH = "mj/canary"
DRIZZLE = "apps/dokploy/drizzle"
# Under a license that does not let the fork ship them.
PROPRIETARY = ":(glob)**/proprietary/**"


def run(*args, check=True):
    result = subprocess.run(args, cwd=ROOT, capture_output=True, text=True)
    if check and result.returncode:
        sys.exit(f"{' '.join(args)} failed:\n{result.stdout}{result.stderr}")
    return result


def git(*args):
    return run("git", *args).stdout.strip()


def succeeds(*args):
    return run("git", *args, check=False).returncode == 0


def contains(ref, commit):
    return succeeds("merge-base", "--is-ancestor", commit, ref)


def fetch():
    git("fetch", "--quiet", "--prune", "origin")
    # Upstream tags stay out of refs/tags, where the fork may have its own.
    git("fetch", "--quiet", "--no-tags", UPSTREAM_URL, f"+refs/heads/canary:{CANARY}", "+refs/tags/v*:refs/sync/tags/v*")


def new_releases():
    """Stable upstream tags that mj/prod-caddy does not contain, oldest first."""
    tags = git("for-each-ref", "--format=%(refname:lstrip=3)", f"--no-merged={PROD}", "refs/sync/tags").split()
    version = {tag: tuple(map(int, tag[1:].split("."))) for tag in tags if re.fullmatch(r"v\d+\.\d+\.\d+", tag)}
    current = json.loads(git("show", f"{PROD}:apps/dokploy/package.json"))["version"]
    floor = tuple(map(int, current[1:].split(".")))
    return sorted((tag for tag in version if version[tag] > floor), key=version.get)


def status():
    behind = git("rev-list", "--count", f"{PROD}..{CANARY}")
    print(f"mj/prod-caddy is {behind} commits behind upstream canary")
    if succeeds("rev-parse", "--verify", f"origin/{SYNC_BRANCH}"):
        behind = git("rev-list", "--count", f"origin/{SYNC_BRANCH}..{CANARY}")
        print(f"{SYNC_BRANCH} is {behind} commits behind upstream canary")
    else:
        print(f"{SYNC_BRANCH} does not exist yet")
    for tag in new_releases():
        print(f"new release {tag}, tagged {git('log', '-1', '--format=%cI', f'refs/sync/tags/{tag}')}")


def release_start(target):
    """Newest mj/canary commit with no upstream code that is missing from the release."""
    if succeeds("rev-parse", "--verify", f"origin/{SYNC_BRANCH}"):
        for commit in git("rev-list", "--first-parent", f"{PROD}..origin/{SYNC_BRANCH}").split():
            if contains(target, git("merge-base", commit, CANARY)):
                return commit
    return PROD


def checkout(branch, start):
    remote = f"origin/{branch}"
    pushed = succeeds("rev-parse", "--verify", remote)
    if succeeds("rev-parse", "--verify", f"refs/heads/{branch}"):
        git("checkout", "--quiet", branch)
        if pushed and not contains("HEAD", remote):
            git("merge", "--quiet", "--ff-only", remote)
    else:
        git("checkout", "--quiet", "--no-track", "-b", branch, remote if pushed else start)


def merge(ref, name):
    if contains("HEAD", ref):
        return
    result = run("git", "merge", "--no-ff", "--no-commit", "-m", f"Merge {name}", ref, check=False)
    if not succeeds("rev-parse", "--verify", "MERGE_HEAD"):
        sys.exit(f"Merging {name} failed:\n{result.stdout}{result.stderr}")
    git("rm", "-rf", "--quiet", "--ignore-unmatch", "--", PROPRIETARY)
    files = git("diff", "--name-only", "--diff-filter=U").splitlines()
    if not files:
        git("commit", "--quiet", "--no-edit")
        return
    print(f"Merging {name} conflicts in {len(files)} files:")
    for file in files:
        print(f"  {file}")
    sys.exit("Resolve them, commit the merge, and run the same command again.")


def add_missing(target, before, after):
    """Copy into target the keys that after has and before does not."""
    for key, value in after.items():
        if key not in before:
            target.setdefault(key, value)
        elif isinstance(value, dict) and isinstance(target.get(key), dict):
            add_missing(target[key], before[key], value)


def carry_fork_schema(target):
    """Add the fork's columns to upstream's new Drizzle snapshots.

    Upstream's snapshots do not know them, so the next migration:generate would drop them.
    """
    def snapshot(ref, number):
        return json.loads(git("show", f"{ref}:{DRIZZLE}/meta/{number:04}_snapshot.json"))

    def last(ref):
        return json.loads(git("show", f"{ref}:{DRIZZLE}/meta/_journal.json"))["entries"][-1]

    tail = last(PROD)
    base = git("merge-base", PROD, target)
    if tail != last(base):
        print(f"{tail['tag']} on mj/prod-caddy is not an upstream migration. Snapshots after it need a manual merge.")
        return
    upstream, fork = snapshot(base, tail["idx"]), snapshot(PROD, tail["idx"])
    for number in range(tail["idx"] + 1, last(target)["idx"] + 1):
        merged = snapshot(target, number)
        add_missing(merged, upstream, fork)
        path = ROOT / DRIZZLE / f"meta/{number:04}_snapshot.json"
        path.write_text(json.dumps(merged, indent=2, ensure_ascii=False))
    git("add", DRIZZLE)
    if not succeeds("diff", "--cached", "--quiet"):
        git("commit", "--quiet", "-m", "Carry the fork's schema into upstream's new snapshots")


def check():
    wanted = (ROOT / ".nvmrc").read_text().strip().lstrip("v")
    if run("node", "--version").stdout.strip() != f"v{wanted}":
        sys.exit(f"The checks need Node {wanted}, from .nvmrc.")
    for command in (
        ["pnpm", "install", "--frozen-lockfile"],
        [sys.executable, "scripts/test-sync-upstream.py"],
        [sys.executable, "scripts/test-mason-release.py"],
        ["pnpm", "run", "typecheck"],
        ["pnpm", "run", "test", "--run"],
        ["pnpm", "--filter=dokploy", "run", "migration:generate"],
    ):
        print(f"\n$ {' '.join(command)}", flush=True)
        if subprocess.run(command, cwd=ROOT, env={**os.environ, "CI": "true"}).returncode:
            sys.exit(f"\n{' '.join(command)} failed. Fix it, commit, and run the same command again.")
    if git("status", "--porcelain"):
        sys.exit("\nThe checks changed files. A new migration means the snapshots and the schema disagree.")


def open_pull_request(branch, tag):
    owner = FORK.split("/")[0]
    pulls = f"repos/{FORK}/pulls"
    existing = run("gh", "api", "-X", "GET", pulls, "-f", f"head={owner}:{branch}", "--jq", ".[0].html_url // empty").stdout.strip()
    if existing:
        return existing
    body = (
        f"Merges upstream {tag} (`{git('rev-parse', '--short', f'refs/sync/tags/{tag}^{{commit}}')}`) into `mj/prod-caddy`, "
        "prepared by `scripts/sync-upstream.py`.\n\n"
        "Passed on this commit: frozen install, sync and release contract tests, type check, tests, "
        "and no schema drift.\n\nUse a merge commit, not a squash, so the next sync has the right base."
    )
    return run(
        "gh", "api", pulls, "-f", f"title=Merge upstream Dokploy {tag}", "-f", f"head={branch}",
        "-f", "base=mj/prod-caddy", "-f", f"body={body}", "--jq", ".html_url",
    ).stdout.strip()


def sync(branch, start, ref, name, push):
    if git("status", "--porcelain"):
        sys.exit("Commit or stash your changes first.")
    checkout(branch, start)
    merge(PROD, "mj/prod-caddy")
    merge(ref, name)
    carry_fork_schema(ref)
    check()
    print(f"\n{branch} contains {name} and passes the checks.")
    if push:
        git("push", "--quiet", "origin", branch)
        print(f"Pushed {branch}.")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=["status", "canary", "release"])
    parser.add_argument("tag", nargs="?", help="upstream release tag, for release")
    parser.add_argument("--push", action="store_true", help="push the branch; for release, also open a pull request")
    args = parser.parse_args()
    if args.tag and args.command != "release":
        parser.error("only release takes a tag")

    fetch()
    if args.command == "status":
        status()
    elif args.command == "canary":
        sync(SYNC_BRANCH, PROD, CANARY, "upstream canary", args.push)
    else:
        releases = new_releases()
        if not releases:
            sys.exit("No new upstream release.")
        tag = args.tag or releases[-1]
        if tag not in releases:
            sys.exit(f"{tag} is not a new upstream release. New: {', '.join(releases)}")
        ref = f"refs/sync/tags/{tag}"
        branch = f"mj/release-{tag}"
        sync(branch, release_start(ref), ref, f"upstream {tag}", args.push)
        if args.push:
            print(open_pull_request(branch, tag))


if __name__ == "__main__":
    main()
