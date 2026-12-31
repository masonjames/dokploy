# DB-snapshot API keys

A DB-snapshot key lets an operator tool create, list, restore and delete
Dokploy PostgreSQL snapshots, and nothing else. Every other API call is refused,
including reads and MCP.

## Make or revoke a key

Run this as root on the Dokploy server:

```bash
docker exec <dokploy container> \
  node dist-server/create-db-snapshot-key.mjs <name>
```

The key is the last line of the output, and it is shown once. Running the
command again with the same name replaces the earlier key of that name for the
instance owner.

To revoke all DB-snapshot keys with a given name:

```bash
docker exec <dokploy container> \
  node dist-server/create-db-snapshot-key.mjs --revoke <name>
```

A key can also be deleted in your profile settings, where its access shows as
`apiKey:dbSnapshot`. The panel and API can't make these keys. A Dokploy version
without this feature rejects them.

## Endpoints

The OpenAPI REST endpoints use plain JSON (no superjson wrapper) with the key
in `x-api-key`. The same procedures are also available over tRPC under
`/api/trpc/dbSnapshot.*` (with superjson).

- `POST /api/dbSnapshot.create` — optional `{ "snapshotId": "sw-snap-..." }`
  (regex `^[a-z0-9][a-z0-9-]{7,63}$`). Returns
  `{ snapshotId, sha256, bytes, createdAt, postgresSystemId, dokployVersion? }`.
  `dokployVersion` is informational only and is never enforced on restore, so
  pre-upgrade snapshots can always be restored during a rollback.
- `GET /api/dbSnapshot.list` — returns `{ snapshots: [...] }`, sorted newest
  first, metadata only.
- `POST /api/dbSnapshot.restore` — `{ "snapshotId": "...", "expectedSha256": "..." }`.
  Verifies file size, `PGDMP` magic, SHA-256 against both metadata and
  `expectedSha256`, and matching `postgresSystemId`, terminates other backend
  connections to `dokploy`, drops all non-system schemas inside one PostgreSQL
  transaction (`BEGIN; ... COMMIT;`, sending `ROLLBACK;` on `pg_restore`
  failure), recreates `public`, and restores the dump. Returns
  `{ restored: true, snapshotId, sha256 }`.
- `POST /api/dbSnapshot.delete` — `{ "snapshotId": "..." }`. Idempotent;
  returns `{ deleted, snapshotId }`.

## Offline crash-recovery restore

If a migration leaves Dokploy unable to start (so the HTTP API is unavailable),
scale Dokploy down first so no restarting container runs `migration.mjs` during
the restore, run a one-off container from the image's default `WORKDIR`
(`/app`), and scale back up:

```bash
docker service scale dokploy=0
# Wait for all dokploy containers to exit before restoring.
docker run --rm --name dokploy-restore \
  -v /etc/dokploy:/etc/dokploy \
  -v /var/run/docker.sock:/var/run/docker.sock \
  <dokploy image> \
  node dist-server/restore-db-snapshot.mjs <snapshotId> <expectedSha256>
docker service scale dokploy=1
```

The helper skips `migration.mjs`, Drizzle startup, and the HTTP server. It
talks to `dokploy-postgres` via `docker exec` over `/var/run/docker.sock`, so it
does **not** need `DATABASE_URL`, any Swarm secret, or `--network dokploy-network`.
The image already sets `WORKDIR /app` and `ENV NODE_ENV=production` (so the
default snapshot path resolves to `/etc/dokploy/db-snapshots`; pass
`-e DOKPLOY_DB_SNAPSHOT_DIR=...` if customized). It prints
`{ "restored": true, "snapshotId": "...", "sha256": "..." }` (no paths) to
stdout and exits `0`, or prints a sanitized error message (no paths or stderr)
to stderr and exits `1`.

## Storage and operational caveats

Snapshots are stored in `DOKPLOY_DB_SNAPSHOT_DIR` (default
`<BASE_PATH>/db-snapshots`, i.e. `/etc/dokploy/db-snapshots` in production,
which is host-persistent across Dokploy container replacements) with directory
mode `0700`, file mode `0600`, symlink rejection, and lock serialization. Only
the current instance owner's `dbSnapshot` key or a non-OAuth instance owner
session may call these procedures; transferred/demoted owners' old keys,
`readOnly`, `updateOnly`, `custom` restricted keys, non-owners, and connected
OAuth apps are refused.

- **Restore is disruptive:** it terminates all other active PostgreSQL
  connections to `dokploy`, except the one that holds Dokploy's release worker
  lock, and replaces every non-system schema. Dokploy exits when it loses that
  one.
- **Restart/reload Dokploy after restoring a pre-upgrade snapshot:** Dokploy
  caches state in memory and runs migrations on startup, so restart the Dokploy
  container/service after rolling back the database to an earlier schema.
- **Credentials and keys revert to snapshot time:** restoring resurrects
  credentials, active sessions, and API keys that existed when the snapshot was
  taken, and can remove or invalidate the DB-snapshot key created after it.
