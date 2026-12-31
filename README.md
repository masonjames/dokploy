# Dokploy + Caddy

A fork of [Dokploy](https://github.com/Dokploy/dokploy), the self-hostable Platform as a Service, that adds [Caddy](https://caddyserver.com) as a web server beside Traefik. Each server runs one or the other, and you can switch from the server's page.

Dokploy's maintainers do not plan to support more than one web server. Both projects are open source, so this fork exists to keep a current Dokploy and a current Caddy working together. It follows upstream releases, and Traefik servers behave as they do upstream.

This fork is maintained by Mason James. It is not affiliated with, endorsed by or supported by Dokploy or Caddy. [FORK.md](FORK.md) lists everything it changes and how it is licensed.

## Caddy in this fork

- **Routes from your domains**: Dokploy renders the Caddyfile from the domains you set on applications and compose services, and reloads Caddy in the background.
- **A Caddy page for every server**: see the running image and whether the live configuration is current, reload, and read the logs.
- **Your own configuration**: add `.caddy` files for global options and extra sites. Caddy checks each change before it goes live, and a rejected change is rolled back.
- **Request logs**: the Requests view reads Caddy's access log, with secrets redacted.
- **Updates**: when the fork ships a newer Caddy, update a server from its page. The new image checks the server's configuration first, and the old container comes back if the new one does not start.
- **Switching**: move a server from Traefik to Caddy, or back, from its page.

## ✨ Features

Everything upstream Dokploy does, with the web server of your choice.

- **Applications**: Deploy any type of application (Node.js, PHP, Python, Go, Ruby, etc.) using Nixpacks, Railpack, Heroku or Paketo Buildpacks, a Dockerfile, or as a static site.
- **Git & Image Sources**: Deploy from GitHub, GitLab, Bitbucket, Gitea, any Git repository, a Docker image, or a drag-and-drop upload, with automatic deploys on push.
- **Preview Deployments**: Get an isolated preview deployment for every GitHub pull request.
- **Rollbacks**: Roll back an application to a previous deployment in one click.
- **Databases**: Create and manage databases with support for PostgreSQL, MySQL, MariaDB, MongoDB, Redis, and libSQL.
- **Backups**: Schedule backups of databases, Docker volumes, and Dokploy itself to S3-compatible destinations, with optional encryption and restore.
- **Docker Compose**: Native support for Docker Compose and Docker Swarm stacks to manage complex applications.
- **Templates**: Deploy open-source templates (Plausible, Pocketbase, Calcom, etc.) with a single click +700 Templates.
- **AI Assistant**: Describe what you want to run and get a ready-to-deploy setup, or let AI analyze your logs, using your own AI provider.
- **Domains & HTTPS**: Route traffic with Traefik or Caddy, chosen per server, with automatic Let's Encrypt certificates, custom certificates, redirects, and basic auth. Traefik adds its middlewares; Caddy takes your own `.caddy` files.
- **DNS Providers**: Manage DNS records in Cloudflare, Route 53, OVH, Porkbun, and Infomaniak from the dashboard.
- **Projects & Environments**: Organize services into projects with separate environments (production, staging, etc.), and duplicate, export, or import them.
- **Environment Variables & Secrets**: Shared project and environment variables encrypted at rest, with secrets pulled from HashiCorp Vault, Infisical, AWS Secrets Manager, AWS Parameter Store, Doppler, Azure Key Vault, Scaleway, Phase, or 1Password.
- **Volumes, Ports & Networks**: Manage mounts, published ports, and custom Docker networks for every service.
- **Patches**: Modify files in your repository at build time without touching the source.
- **Schedules**: Run cron jobs inside your applications, compose services, or directly on your servers.
- **Real-time Monitoring**: Monitor CPU, memory, storage, and network usage for every resource, plus Traefik or Caddy request logs.
- **Logs & Metrics**: Ship container logs and host/container metrics to Grafana (Loki, Prometheus/Mimir), Datadog, New Relic, InfluxDB, VictoriaMetrics, Better Stack, Elasticsearch/OpenSearch, Splunk, or AWS CloudWatch, tagged by project/environment/application.
- **Docker Management**: Manage containers, images, and volumes, browse their files, and open a web terminal into any container.
- **Notifications**: Get notified about deployments, backups, and server events via Slack, Discord, Telegram, Email, Resend, Gotify, Ntfy, Pushover, Mattermost, Microsoft Teams, Lark, or a custom webhook.
- **Multi Server**: Deploy to remote servers, offload builds to dedicated build servers, move services between servers, and harden them with Fail2ban and SSH settings.
- **Multi Node & High Availability**: Scale applications across multiple nodes using Docker Swarm and run stateless apps with high availability.
- **Sandboxes**: Launch ephemeral, isolated containers on demand through the API.
- **Built for AI Agents**: Let agents like Claude, Cursor, or Codex deploy and operate your infrastructure through the official [MCP server](https://github.com/Dokploy/mcp), which exposes the Dokploy API as tools.
- **CLI/API/SDK**: Manage everything from the [CLI](https://github.com/Dokploy/cli), the REST API (with OpenAPI docs and API keys), or the [TypeScript SDK](https://github.com/Dokploy/sdk), or run Dokploy headless with `DOKPLOY_HEADLESS=true` to serve only the API.
- **Users & Permissions**: Invite your team to organizations with owner, admin, and member roles, plus custom roles (Enterprise).
- **Authentication**: Secure accounts with 2FA and passkeys, plus SSO (OIDC/SAML), SCIM provisioning, and SSO-protected services via forward auth (Enterprise).
- **Audit Logs & Whitelabeling**: Track every action in your organization and brand Dokploy as your own (Enterprise).
- **Self-Hosted**: Self-host Dokploy on your VPS.

## 🚀 Getting Started

**On a new server** (x86-64 Linux, with ports 80, 443 and 3000 free), as root:

```bash
curl -fsSL https://raw.githubusercontent.com/masonjames/dokploy-caddy/mj/prod-caddy/install.sh -o install.sh
bash install.sh
```

[`install.sh`](install.sh) installs Docker if it is missing, PostgreSQL, Caddy, and the fork's image at the release it names by digest. Then open port 3000 and create the admin account straight away: whoever opens it first owns the server. To use Traefik instead of Caddy, switch on the server's page in the panel.

**On a server that runs upstream Dokploy** v0.30.8 or later, up to the version below, back up the `dokploy` database first. Going back to upstream is not tested, so that backup is the way back. Then point the service at the image from `install.sh`:

```bash
docker service update --image ghcr.io/masonjames/dokploy-caddy@sha256:<digest> dokploy
```

Accounts, projects and Traefik stay as they are.

| Fork image | Upstream version |
| --- | --- |
| `6744dfba` | v0.32.0 |
| `abff6f8c` | v0.32.1 |
| `ba8afdc6` | v0.32.1, plus update-only and database snapshot keys, and a safe web server restore |
| `93cc861e` (tag `v0.32.2`) | v0.32.2 |
| `b2d44d1f` (tag `v0.32.2-1`) | v0.32.2, with the bundled tools rebuilt against known vulnerabilities |

Do not use upstream's install or update script on a server that runs the fork: it installs upstream Dokploy. The panel's own update button is turned off for the same reason.

[docs.dokploy.com](https://docs.dokploy.com) describes everything the fork shares with upstream.

## 💬 Support

Questions and bugs about this fork belong in [its issues](https://github.com/masonjames/dokploy-caddy/issues), not in Dokploy's Discord or issue tracker. To report a vulnerability, see [SECURITY.md](SECURITY.md).

## 🤝 Contributing

Pull requests go to the `mj/prod-caddy` branch. The [Contributing Guide](CONTRIBUTING.md) is upstream's, and its setup and conventions apply here. A change that does not depend on Caddy is usually better offered to [upstream Dokploy](https://github.com/Dokploy/dokploy), which this fork then picks up.

## 🙏 Credits

Dokploy is the work of [Mauricio Siu](https://github.com/Siumauricio) and its [contributors](https://github.com/Dokploy/dokploy/graphs/contributors). Caddy is the work of [Matt Holt](https://github.com/mholt) and its [contributors](https://github.com/caddyserver/caddy/graphs/contributors). If this fork is useful to you, consider sponsoring them.
