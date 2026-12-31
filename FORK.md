# About this fork

This repository is a fork of [Dokploy](https://github.com/Dokploy/dokploy)
that adds [Caddy](https://caddyserver.com) as a web server beside Traefik. It
is maintained by Mason James. The maintained branch is `mj/prod-caddy`.

It is **not affiliated with, endorsed by or supported by Dokploy or Caddy**.
Their names are used here only to say what this software is built from. Please
don't take questions about this fork to Dokploy's Discord or issue tracker;
[open an issue here](https://github.com/masonjames/dokploy-caddy/issues).

## Why it exists

Caddy support was offered upstream in
[Dokploy#5567](https://github.com/Dokploy/dokploy/pull/5567). Dokploy's
maintainers do not plan to support more than one web server, which is their
call to make. Both projects are open source, so the work continues here.

The fork has one aim: a current Dokploy with a current Caddy. It follows
upstream releases closely, keeps Caddy up to date, and keeps Traefik working
as it does upstream, so a server can use either one.

## What the fork changes

| Area | Change |
| --- | --- |
| Web server | Caddy as a web server, chosen per server, beside Traefik: a Caddyfile rendered from the database, background sync, request logs with secrets redacted, a Caddy page in the server view with its own configuration files, and switching a server between the two |
| Deployments | A lane for deploying an image pinned by digest, with a check that the running revision is the expected one |
| Teardown | Compose and stack teardown that verifies what it removed, including web server routes |
| Builds | An admission check for host build capacity before a build starts |
| Access | Administrator-only API keys, a built-in read-only role for release observation, [update-only keys](docs/operations/update-only-key.md) that can only change the image of the services they name, and [DB-snapshot keys](docs/operations/db-snapshot-key.md) that can only create, list, restore and delete Dokploy database snapshots |
| Health | Recognizes health checks defined in the image, and reports when runtime health evidence is unavailable |
| Release tooling | A release pipeline that pins its actions, scans images before publication and patches flagged dependencies |

The exact difference is always `git diff` between this branch and the upstream
commit it was last merged from.

## Staying current

- **Dokploy.** `mj/canary` merges upstream's `canary` branch daily, so that
  conflicts are settled before a release. When upstream tags a release, it
  goes into `mj/prod-caddy` by pull request. See
  [Syncing with upstream](docs/operations/upstream-sync.md).
- **Caddy.** The fork runs the official `caddy` image at a pinned version and
  raises the pin as Caddy releases. A server moves to the new image from its
  Caddy page.

## License

See [LICENSE.MD](LICENSE.MD).

- Everything in this repository is under the **Apache License 2.0**, including
  the fork's own changes.
- Upstream also has `/proprietary` directories under the Dokploy Source
  Available License ([LICENSE_PROPRIETARY.md](LICENSE_PROPRIETARY.md)), which
  does not allow them to be redistributed. **This fork leaves them out.** It
  has no license keys, single sign-on, SCIM, custom roles, stored audit logs,
  resource limit profiles, whitelabeling or Dokploy Cloud servers. The
  `/replacements` directories hold the fork's own code, which answers as
  Dokploy does without a license.
- Before you move a licensed Dokploy server to this fork, turn off enforced
  single sign-on, or nobody can sign in. Also turn off SSO on domains, and give
  members with a custom role a standard one.
- Caddy is not part of this repository. It runs as its own container, under
  the Apache License 2.0.
