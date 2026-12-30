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
  `{ snapshotId, sha256, bytes, createdAt, postgresSystemId }`.
- `GET /api/dbSnapshot.list` — returns `{ snapshots: [...] }`, sorted newest
  first, metadata only.
- `POST /api/dbSnapshot.restore` — `{ "snapshotId": "...", "expectedSha256": "..." }`.
  Verifies file size, `PGDMP` magic, SHA-256 against both metadata and
  `expectedSha256`, and matching `postgresSystemId`, terminates other backend
  connections to `dokploy`, then restores inside one PostgreSQL transaction
  (`BEGIN; ... COMMIT;`, sending `ROLLBACK;` on `pg_restore` failure). Returns
  `{ restored: true, snapshotId, sha256 }`.
- `POST /api/dbSnapshot.delete` — `{ "snapshotId": "..." }`. Idempotent;
  returns `{ deleted, snapshotId }`.

Snapshots are stored in `DOKPLOY_DB_SNAPSHOT_DIR` (default
`<BASE_PATH>/db-snapshots`) with directory mode `0700`, file mode `0600`,
symlink rejection, and lock serialization. Only a `dbSnapshot` key or a
non-OAuth instance owner session may call these procedures; `readOnly`,
`updateOnly`, `custom` restricted keys, non-owners, and connected OAuth apps
are refused.
