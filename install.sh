#!/bin/bash
# Installs the Dokploy + Caddy fork on a new Linux server: Docker, a one-node
# swarm, PostgreSQL, the fork at the release below, and Caddy. Run as root.
#
# It is safe to run again after a failed run: finished steps are kept. A server
# that already has a Traefik container keeps it; switch it in the panel.
#
# DOKPLOY_IMAGE overrides the image. ADVERTISE_ADDR overrides the swarm address.
# Set ENDPOINT_MODE=dnsrr on kernels without IPVS, such as Proxmox LXC containers.
set -euo pipefail

DOCKER_VERSION=28.5.0
POSTGRES_IMAGE=postgres:16
# Keep equal to CADDY_IMAGE in packages/server/src/utils/caddy/caddyfile.ts.
CADDY_IMAGE=caddy:2.11.9
DOKPLOY_IMAGE=${DOKPLOY_IMAGE:-ghcr.io/masonjames/dokploy-caddy@sha256:a97f7bf7e3a112cfdcaf24fc29bfcd43b8542f1fd7eb2d33df3660107e28f5ae}
ENDPOINT_MODE=${ENDPOINT_MODE:-vip}

fail() {
	printf 'Error: %s\n' "$1" >&2
	exit 1
}

private_address() {
	ip -o -4 addr show scope global |
		awk '$2 !~ /^(docker|br-|veth|tailscale)/ { sub("/.*", "", $4); print $4 }' |
		grep -E '^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[01])\.)' | head -n1 || true
}

default_route_address() {
	ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n1 || true
}

[ "$(id -u)" = 0 ] || fail "run this script as root"
[ "$(uname -sm)" = "Linux x86_64" ] || fail "the image is built for x86-64 Linux only"
for tool in curl ip openssl ss; do
	command -v "$tool" >/dev/null || fail "$tool is not installed"
done

exists() {
	docker "$1" inspect "$2" >/dev/null 2>&1
}

if command -v docker >/dev/null; then
	docker info >/dev/null || fail "Docker is installed but not running"
	if exists volume dokploy-postgres && ! exists secret dokploy_postgres_password; then
		fail "a Dokploy database is already on this server, but its password is not"
	fi
fi
if exists service dokploy; then
	running=$(docker service inspect dokploy --format '{{.Spec.TaskTemplate.ContainerSpec.Image}}')
	[ "$running" = "$DOKPLOY_IMAGE" ] || fail "this server already runs $running"
else
	ports=(80 443 3000)
	if exists container dokploy-caddy || exists container dokploy-traefik; then
		ports=(3000)
	fi
	for port in "${ports[@]}"; do
		[ -z "$(ss -Hltn "sport = :$port")" ] || fail "port $port is already in use"
	done
fi

if ! command -v docker >/dev/null; then
	echo "Installing Docker $DOCKER_VERSION"
	installer=$(mktemp)
	trap 'rm -f "$installer"' EXIT
	curl -fsSL --proto '=https' https://get.docker.com -o "$installer"
	sh "$installer" --version "$DOCKER_VERSION"
	if command -v apt-mark >/dev/null; then
		apt-mark hold docker-ce docker-ce-cli docker-ce-rootless-extras
	fi
fi

echo "Downloading images"
for image in "$POSTGRES_IMAGE" "$CADDY_IMAGE" "$DOKPLOY_IMAGE"; do
	docker pull -q "$image"
done

if [ "$(docker info --format '{{.Swarm.LocalNodeState}}')" != active ]; then
	address=${ADVERTISE_ADDR:-$(private_address)}
	address=${address:-$(default_route_address)}
	[ -n "$address" ] || fail "no server address found; set ADVERTISE_ADDR"
	echo "Starting the swarm on $address"
	docker swarm init --advertise-addr "$address" >/dev/null
fi
exists network dokploy-network ||
	docker network create --driver overlay --attachable dokploy-network >/dev/null

install -d -m 0755 /etc/dokploy
for secret in dokploy_postgres_password dokploy_auth_secret; do
	exists secret "$secret" ||
		openssl rand -hex 32 | docker secret create "$secret" - >/dev/null
done

echo "Starting PostgreSQL"
exists service dokploy-postgres || docker service create --quiet \
	--name dokploy-postgres \
	--constraint node.role==manager \
	--endpoint-mode "$ENDPOINT_MODE" \
	--network dokploy-network \
	--env POSTGRES_USER=dokploy \
	--env POSTGRES_DB=dokploy \
	--env POSTGRES_PASSWORD_FILE=/run/secrets/postgres_password \
	--secret source=dokploy_postgres_password,target=/run/secrets/postgres_password \
	--mount type=volume,source=dokploy-postgres,target=/var/lib/postgresql/data \
	"$POSTGRES_IMAGE" >/dev/null

echo "Starting Dokploy"
exists service dokploy || docker service create --quiet --detach \
	--name dokploy \
	--constraint node.role==manager \
	--endpoint-mode "$ENDPOINT_MODE" \
	--network dokploy-network \
	--mount type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock \
	--mount type=bind,source=/etc/dokploy,target=/etc/dokploy \
	--mount type=volume,source=dokploy,target=/root/.docker \
	--secret source=dokploy_postgres_password,target=/run/secrets/postgres_password \
	--secret source=dokploy_auth_secret,target=/run/secrets/dokploy_auth_secret \
	--env POSTGRES_PASSWORD_FILE=/run/secrets/postgres_password \
	--env BETTER_AUTH_SECRET_FILE=/run/secrets/dokploy_auth_secret \
	--publish published=3000,target=3000,mode=host \
	--update-parallelism 1 \
	--update-order stop-first \
	"$DOKPLOY_IMAGE" >/dev/null

wait_for_dokploy() {
	for _ in $(seq 90); do
		curl -fs -o /dev/null --max-time 5 http://127.0.0.1:3000/api/health && return
		sleep 2
	done
	fail "Dokploy did not start; see: docker service logs dokploy"
}
wait_for_dokploy

proxy=dokploy-caddy
caddy=/etc/dokploy/caddy
placeholder="# Placeholder from install.sh, until Dokploy writes its own file."
if exists container dokploy-traefik; then
	proxy=dokploy-traefik
elif ! exists container dokploy-caddy; then
	echo "Starting Caddy"
	# A new Dokploy database says Traefik; the panel's switch sets this same column.
	database=$(docker ps -q --filter label=com.docker.swarm.service.name=dokploy-postgres)
	updated=$(docker exec "$database" psql -U dokploy -d dokploy -qAt -v ON_ERROR_STOP=1 -c \
		"UPDATE \"webServerSettings\" SET \"webServerProvider\" = 'caddy' RETURNING 1") ||
		fail "could not select Caddy in Dokploy's database"
	[ "$updated" = 1 ] || fail "Dokploy has no web server settings yet; run this script again"

	certificates=/etc/dokploy/traefik/dynamic/certificates
	mkdir -p "$caddy/global" "$caddy/sites" "$caddy/data" "$caddy/config" "$certificates"
	[ -e "$caddy/global/custom.caddy" ] ||
		echo "# Your own global options, for example trusted_proxies. Dokploy never changes this file." >"$caddy/global/custom.caddy"
	[ -e "$caddy/sites/custom.caddy" ] ||
		echo "# Your own sites. Dokploy never changes this file." >"$caddy/sites/custom.caddy"
	# Caddy needs a file to start with. Dokploy writes the real one when it restarts below.
	[ -e "$caddy/Caddyfile" ] || printf '%s\nhttp:// {\n\trespond 404\n}\n' "$placeholder" >"$caddy/Caddyfile"
	# Keep the same as createCaddy in packages/server/src/utils/caddy/cutover.ts.
	docker run -d \
		--name dokploy-caddy \
		--restart always \
		--network dokploy-network \
		-v "$caddy:/etc/caddy" \
		-v "$caddy/data:/data" \
		-v "$caddy/config:/config" \
		-v "$certificates:$certificates:ro" \
		-p 80:80/tcp -p 443:443/tcp -p 443:443/udp \
		"$CADDY_IMAGE" caddy run --resume --config /etc/caddy/Caddyfile >/dev/null
fi
if [ "$proxy" = dokploy-caddy ]; then
	docker start dokploy-caddy >/dev/null
	if grep -qxF "$placeholder" "$caddy/Caddyfile"; then
		docker service update --quiet --force dokploy >/dev/null
		wait_for_dokploy
		for _ in $(seq 30); do
			grep -qxF "$placeholder" "$caddy/Caddyfile" || break
			sleep 1
		done
		! grep -qxF "$placeholder" "$caddy/Caddyfile" ||
			fail "Dokploy did not configure Caddy; run this script again"
	fi
fi

# At boot Docker can start the container before the swarm network is ready and
# then gives up on it. The panel's server setup installs the same units for Traefik.
if [ -d /run/systemd/system ]; then
	cat >"/etc/systemd/system/$proxy.service" <<EOF
[Unit]
Description=Start $proxy when Docker failed to start it
After=docker.service
Requisite=docker.service

[Service]
Type=oneshot
ExecStart=/bin/sh -c 'for i in \$\$(seq 1 90); do [ -z "\$\$(docker inspect -f "{{.State.Error}}" $proxy 2>/dev/null)" ] && exit 0; docker start $proxy >/dev/null 2>&1 && exit 0; sleep 2; done; exit 1'

[Install]
WantedBy=multi-user.target
EOF
	cat >"/etc/systemd/system/$proxy.timer" <<EOF
[Unit]
Description=Check $proxy every minute

[Timer]
OnBootSec=1min
OnUnitActiveSec=1min

[Install]
WantedBy=timers.target
EOF
	systemctl daemon-reload
	systemctl enable --quiet "$proxy.service"
	systemctl enable --quiet --now "$proxy.timer"
fi

echo "Dokploy is running on port 3000. Create the admin account there first: whoever opens it first owns the server."
