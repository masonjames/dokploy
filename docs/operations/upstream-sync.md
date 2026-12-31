# Syncing with upstream

`scripts/sync-upstream.py` keeps the fork ready for the next upstream release.
Conflicts are resolved as upstream canary moves, so that little is left to do on
release day.

| Branch | Holds |
| --- | --- |
| `mj/prod-caddy` | What production runs. Takes upstream releases only, by pull request. |
| `mj/canary` | `mj/prod-caddy` plus the latest upstream canary. Never deployed. |
| `mj/release-vX.Y.Z` | One upstream release, on its way into `mj/prod-caddy`. |

## Every day

```bash
scripts/sync-upstream.py status
scripts/sync-upstream.py canary --push
```

This needs a clean checkout, the Node version in `.nvmrc`, pnpm, and `gh` for
`release --push`. It merges both sides into `mj/canary`, adds the fork's columns
to upstream's new Drizzle snapshots, and runs the release contract, type check,
tests and schema drift check. It pushes only if all of them pass.

If it stops, fix the cause, commit, and run the same command again.

Run it from a scheduled Claude session or by hand. GitHub Actions is not used.

## When upstream releases

```bash
scripts/sync-upstream.py release --push
```

The release branch starts from the newest `mj/canary` commit that has no upstream
code beyond the tag. It keeps the conflict fixes made so far and leaves out
canary work that upstream has not released. The command then runs the same
checks and opens a pull request.

1. Merge the pull request with a merge commit. A squash loses the merge base, and
   the next sync would raise every conflict again.
2. Build the image and scan it with Trivy and Grype, which rate findings differently.
   The checks above do not build it.
3. Follow the platform-infra
   [candidate preflight](https://github.com/masonjames/platform-infra/blob/main/docs/runbooks/workflows/dokploy-fork-candidate-preflight.md)
   for the 72-hour cooldown and the migration rehearsal. Deployment needs its own
   approval.
4. Publish the image with two tags, the full commit and the upstream version, and
   make a GitHub release of that commit with the same version. When the cooldown
   ends, put the new digest in `install.sh` and the version in the README's table.

## Usual conflicts

| Where | Keep |
| --- | --- |
| `Dockerfile` | The fork's pinned, patched image. Add any new package or tool that upstream needs. |
| `packages/server/src/services/*`, builders | The fork's `withHostBuildAdmission` block around every pull and build. Put upstream's new steps inside it if they pull or build, and after it if not. |
| Web server code and settings pages | Both Traefik and Caddy. A new Traefik action needs a Caddy version or a refusal on Caddy servers. |
| `replacements/` folders | The fork's own code. The sync drops upstream's `proprietary` folders, which the fork may not ship. When upstream's open code calls something new in them, add a version to `replacements` that behaves as Dokploy does without a license, and import from there. |
| API key access, `trpc.ts`, deployment queue | The lists of procedures open to [update-only keys](update-only-key.md) and [DB-snapshot keys](db-snapshot-key.md), checked before anything else, and the deployment ID that travels from the queue to `createDeployment` and `createDeploymentCompose`. |
| `utils/restore/web-server.ts` | The fork's in-place restore. Upstream drops the database and empties `/etc/dokploy`, which stops the fork's Dokploy partway and leaves Caddy without its files. |
| `pnpm-lock.yaml` | Upstream's file, then `pnpm install --lockfile-only` to add the fork's overrides. |
| `drizzle/meta/_journal.json` | Upstream's numbers and timestamps. Renumber a fork migration that production has not applied. Never change one that it has. |
| `drizzle/fork/` | The fork's own migrations. They run after Dokploy's and are recorded in their own table, so the numbers never collide. Their columns are also in Dokploy's latest snapshot, and the sync carries them forward. |
| `better-auth` packages, `lib/auth.ts` | The fork's 1.7, without the SSO and SCIM plugins, while Dokploy is on 1.6. When Dokploy moves to 1.7, its migration will add columns that `drizzle/fork/0000_better_auth_1_7.sql` already added: change those statements to `IF NOT EXISTS`. |

If upstream changes the Node version, also change the pinned images in the
`Dockerfile` and the versions in `scripts/test-mason-release.py`.
