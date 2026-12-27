import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	certificateBundle,
	switchToCaddyScript,
	switchToTraefikScript,
	updateCaddyScript,
} from "@dokploy/server/utils/caddy/cutover";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hasOpenSsl, issueCertificate } from "./certificate";

describe.skipIf(!hasOpenSsl())("certificateBundle", () => {
	const issue = (names: string[], days?: number) => {
		const { certificate, key } = issueCertificate(names, days);
		return {
			certificate: Buffer.from(certificate).toString("base64"),
			key: Buffer.from(key).toString("base64"),
		};
	};

	it("carries valid certificates, one line per name, and leaves the rest", () => {
		const single = issue(["carry.test"]);
		const acme = {
			letsencrypt: {
				Certificates: [
					{ domain: { main: "carry.test" }, ...single },
					{
						domain: { main: "a.test", sans: ["B.test"] },
						...issue(["a.test", "B.test"]),
					},
					{ domain: { main: "*.wild.test" }, ...issue(["*.wild.test"]) },
					{
						domain: { main: "wrong-key.test" },
						...issue(["wrong-key.test"]),
						key: single.key,
					},
					// Valid for one day: carried today, left out once it has expired.
					{ domain: { main: "old.test" }, ...issue(["old.test"], 1) },
				],
			},
		};
		const names = (now?: Date) =>
			certificateBundle(JSON.stringify(acme), now)
				.split("\n")
				.map((line) => line.split(" ")[0]?.split("/").pop());
		expect(names()).toEqual(["carry.test", "a.test", "b.test", "old.test"]);
		expect(names(new Date(Date.now() + 2 * 86400000))).toEqual([
			"carry.test",
			"a.test",
			"b.test",
		]);
		expect(certificateBundle("{}")).toBe("");
	});
});

// Docker, reduced to what the switch scripts ask of it. A container is a few
// files: its status, its restart policy, its restart count and its networks.
const DOCKER = `#!/bin/sh
get() { cat "$STATE/$1.$2" 2>/dev/null; }
put() { printf %s "$3" > "$STATE/$1.$2"; }
exists() { [ -e "$STATE/$1.status" ]; }
case "$1" in
ps)
	[ ! -e "$STATE/unreachable" ] || exit 1
	for file in "$STATE"/*.status; do [ ! -e "$file" ] || basename "$file" .status; done ;;
inspect)
	if [ "$2" != -f ]; then exists "$2"; exit; fi
	exists "$4" || exit 1
	case "$3" in
	*RestartCount*) echo "$(get "$4" status) $(get "$4" count)" ;;
	*Networks*) get "$4" networks ;;
	*Config.Image*) get "$4" image ;;
	*RestartPolicy*) get "$4" restart ;;
	*) get "$4" status ;;
	esac ;;
update) exists "$4" && [ ! -e "$STATE/locked-$4" ] && put "$4" restart "$3" ;;
stop) exists "$2" && put "$2" status exited ;;
start)
	exists "$2" || exit 1
	[ ! -e "$STATE/autosaves" ] || [ "$(get "$2" image)" != new ] || echo new > "$AUTOSAVE"
	if [ -e "$STATE/crashes-$2" ] || { [ -e "$STATE/crashes-new" ] && [ "$(get "$2" image)" = new ]; }; then put "$2" status restarting; put "$2" count 1
	else put "$2" status running; put "$2" count 0; fi ;;
rm) shift; for name; do [ "$name" = -f ] || rm -f "$STATE/$name".*; done ;;
rename) for file in "$STATE/$2".*; do mv "$file" "$STATE/$3.\${file##*.}"; done ;;
create) put "$3" status created; put "$3" restart no; put "$3" networks "$5 "; put "$3" image new ;;
run) [ ! -e "$STATE/rejects" ] || { echo "Error: unrecognized directive"; exit 1; } ;;
exec) [ "$(get "$2" status)" = running ] ;;
network) put "$4" networks "$(get "$4" networks)$3 " ;;
image) [ -e "$STATE/image" ] ;;
pull) : > "$STATE/image" ;;
esac
`;

describe("the switch scripts", () => {
	const CADDY = "dokploy-caddy";
	const TRAEFIK = "dokploy-traefik";
	let folder = "";
	let caddyPath = "";
	let state = "";

	beforeEach(() => {
		folder = mkdtempSync(join(tmpdir(), "dokploy-switch-"));
		caddyPath = join(folder, "folder with spaces");
		state = join(folder, "state");
		mkdirSync(join(caddyPath, "data"), { recursive: true });
		mkdirSync(state);
		mkdirSync(join(folder, "bin"));
		writeFileSync(join(folder, "bin/docker"), DOCKER, { mode: 0o755 });
		writeFileSync(join(folder, "bin/sleep"), "#!/bin/sh\n", { mode: 0o755 });
	});
	afterEach(() => rmSync(folder, { recursive: true, force: true }));

	const put = (file: string, content = "") =>
		writeFileSync(join(state, file), content);
	const container = (name: string, status: string, restart: string) => {
		put(`${name}.status`, status);
		put(`${name}.restart`, restart);
		put(`${name}.count`, "0");
		put(`${name}.networks`, "dokploy-network isolated ");
	};
	const read = (file: string) => readFileSync(join(state, file), "utf8");
	const containers = () =>
		Object.fromEntries(
			[CADDY, TRAEFIK].map((name) => [
				name,
				existsSync(join(state, `${name}.status`))
					? `${read(`${name}.status`)} ${read(`${name}.restart`)}`
					: "gone",
			]),
		);
	const run = (
		script: typeof switchToCaddyScript | typeof updateCaddyScript,
	) => {
		const options = {
			image: "caddy:2.11.9",
			caddy: CADDY,
			traefik: TRAEFIK,
			network: "dokploy-network",
			publish: ["80:80", "443:443", "443:443/udp"],
			caddyPath,
			certificatesPath: "/certificates",
		};
		const { status, stdout, stderr } = spawnSync(
			"sh",
			["-c", script(options)],
			{
				encoding: "utf8",
				env: {
					NODE_ENV: "test",
					PATH: `${join(folder, "bin")}:/usr/bin:/bin`,
					STATE: state,
					AUTOSAVE: join(caddyPath, "config/caddy/autosave.json"),
				},
			},
		);
		return { status, stdout: stdout.trim(), stderr: stderr.trim() };
	};

	it("to Caddy: swaps the proxies, joins Traefik's networks, unpacks the certificates", () => {
		container(TRAEFIK, "running", "always");
		const text = (value: string) => Buffer.from(value).toString("base64");
		// No newline after the last line, as certificateBundle leaves it.
		writeFileSync(
			join(caddyPath, "data/certificates.import"),
			["a.test", "b.test"]
				.map(
					(name) => `store/${name} ${text(`for ${name}`)} ${text("key")} e30=`,
				)
				.join("\n"),
		);
		expect(run(switchToCaddyScript)).toEqual({
			status: 0,
			stdout: "Caddy is serving",
			stderr: "",
		});
		expect(containers()).toEqual({
			[CADDY]: "running always",
			[TRAEFIK]: "exited no",
		});
		expect(read(`${CADDY}.networks`)).toBe("dokploy-network isolated ");
		expect(
			readFileSync(join(caddyPath, "data/store/b.test/b.test.crt"), "utf8"),
		).toBe("for b.test");
		expect(existsSync(join(caddyPath, "data/certificates.import"))).toBe(false);
		expect(existsSync(join(caddyPath, "sites/custom.caddy"))).toBe(true);
		expect(existsSync(join(caddyPath, "switching"))).toBe(false);
	});

	it("to Caddy: puts Traefik back when Caddy exits at start", () => {
		container(TRAEFIK, "running", "always");
		put(`crashes-${CADDY}`);
		const { status, stderr } = run(switchToCaddyScript);
		expect(status).toBe(1);
		expect(stderr).toBe("Caddy did not start, so Traefik is serving again");
		expect(containers()).toEqual({
			[CADDY]: "gone",
			[TRAEFIK]: "running always",
		});
	});

	it("to Caddy: only sets the restart policies when Caddy already serves", () => {
		container(CADDY, "running", "no");
		container(TRAEFIK, "exited", "always");
		expect(run(switchToCaddyScript).stdout).toBe("Caddy is already serving");
		expect(containers()).toEqual({
			[CADDY]: "running always",
			[TRAEFIK]: "exited no",
		});
	});

	it("to Traefik: swaps the proxies", () => {
		container(CADDY, "running", "always");
		container(TRAEFIK, "exited", "no");
		expect(run(switchToTraefikScript)).toEqual({
			status: 0,
			stdout: "Traefik is serving",
			stderr: "",
		});
		expect(containers()).toEqual({
			[CADDY]: "exited no",
			[TRAEFIK]: "running always",
		});
	});

	it.each([
		[
			"Traefik exits at start",
			`crashes-${TRAEFIK}`,
			"Traefik did not start, so Caddy is serving again",
		],
		[
			"Caddy keeps its restart policy",
			`locked-${CADDY}`,
			`could not change the restart policy of ${CADDY}`,
		],
	])("to Traefik: puts Caddy back when %s", (_, flag, message) => {
		container(CADDY, "running", "always");
		container(TRAEFIK, "exited", "no");
		put(flag);
		const { status, stderr } = run(switchToTraefikScript);
		expect(status).toBe(1);
		expect(stderr).toBe(message);
		expect(containers()).toEqual({
			[CADDY]: "running always",
			[TRAEFIK]: "exited no",
		});
	});

	it("to Traefik: reports a Traefik container that is gone, with Caddy stopped", () => {
		container(CADDY, "running", "always");
		expect(run(switchToTraefikScript).stdout).toBe("missing");
		expect(containers()).toEqual({ [CADDY]: "exited no", [TRAEFIK]: "gone" });
	});

	it("to Traefik: starts Traefik when the Caddy container is gone", () => {
		container(TRAEFIK, "exited", "no");
		expect(run(switchToTraefikScript).stdout).toBe("Traefik is serving");
		expect(containers()).toEqual({
			[CADDY]: "gone",
			[TRAEFIK]: "running always",
		});
	});

	const NEW = "caddy:2.11.9";
	const serving = () => `${read(`${CADDY}.image`)} ${containers()[CADDY]}`;
	const leftovers = () =>
		["next", "previous"].filter((name) =>
			existsSync(join(state, `${CADDY}-${name}.status`)),
		);
	const oldCaddy = () => {
		container(CADDY, "running", "always");
		put(`${CADDY}.image`, "caddy:2.10.2");
		mkdirSync(join(caddyPath, "config/caddy"), { recursive: true });
		writeFileSync(join(caddyPath, "config/caddy/autosave.json"), "old");
	};

	it("update: replaces the container, keeps its networks, removes its copies", () => {
		oldCaddy();
		expect(run(updateCaddyScript)).toEqual({
			status: 0,
			stdout: `Caddy runs ${NEW}`,
			stderr: "",
		});
		expect(serving()).toBe("new running always");
		expect(read(`${CADDY}.networks`)).toBe("dokploy-network isolated ");
		expect(leftovers()).toEqual([]);
		expect(readdirSync(join(caddyPath, "config/caddy"))).toEqual([
			"autosave.json",
		]);
		expect(existsSync(join(caddyPath, "switching"))).toBe(false);
	});

	it("update: leaves everything as it is when Docker cannot list containers", () => {
		oldCaddy();
		put("unreachable", "");
		expect(run(updateCaddyScript)).toMatchObject({ status: 1, stdout: "" });
		expect(serving()).toBe("caddy:2.10.2 running always");
	});

	it("update: leaves Caddy alone when the new image rejects the configuration", () => {
		oldCaddy();
		put("rejects");
		const { status, stderr } = run(updateCaddyScript);
		expect(status).toBe(1);
		expect(stderr).toBe(
			`Error: unrecognized directive\n${NEW} does not accept this server's configuration, so Caddy was left as it is`,
		);
		expect(serving()).toBe("caddy:2.10.2 running always");
		expect(leftovers()).toEqual([]);
	});

	it("update: puts the previous container and its saved config back when the new one exits", () => {
		oldCaddy();
		put("crashes-new");
		const { status, stderr } = run(updateCaddyScript);
		expect(status).toBe(1);
		expect(stderr).toBe(
			"The update did not finish, so the previous Caddy is serving again",
		);
		expect(serving()).toBe("caddy:2.10.2 running always");
		expect(leftovers()).toEqual([]);
		expect(
			readFileSync(join(caddyPath, "config/caddy/autosave.json"), "utf8"),
		).toBe("old");
	});

	it("update: leaves no saved config of the new Caddy behind where the old one had none", () => {
		container(CADDY, "running", "always");
		put(`${CADDY}.image`, "caddy:2.10.2");
		put("autosaves");
		put("crashes-new");
		expect(run(updateCaddyScript).status).toBe(1);
		expect(serving()).toBe("caddy:2.10.2 running always");
		expect(existsSync(join(caddyPath, "config/caddy/autosave.json"))).toBe(
			false,
		);
		expect(
			existsSync(join(caddyPath, "config/caddy/autosave.json.absent")),
		).toBe(false);
	});

	it("update: does nothing to a Caddy that is current, and starts one that was stopped", () => {
		container(CADDY, "exited", "always");
		put(`${CADDY}.image`, NEW);
		expect(run(updateCaddyScript).stdout).toBe(`Caddy already runs ${NEW}`);
		expect(serving()).toBe(`${NEW} running always`);
	});

	const move = (from: string, to: string) => {
		for (const file of ["status", "restart", "count", "networks", "image"]) {
			writeFileSync(join(state, `${to}.${file}`), read(`${from}.${file}`));
			rmSync(join(state, `${from}.${file}`));
		}
	};
	const staged = () => {
		oldCaddy();
		put(`${CADDY}.status`, "exited");
		container(`${CADDY}-next`, "running", "no");
		put(`${CADDY}-next.image`, "new");
	};

	it.each([
		["before the renames", () => {}],
		["between the renames", () => move(CADDY, `${CADDY}-previous`)],
		[
			"after the renames, before the restart policy",
			() => {
				move(CADDY, `${CADDY}-previous`);
				move(`${CADDY}-next`, CADDY);
			},
		],
	])(
		"update: starts over from the old Caddy after a run killed %s",
		(_, kill) => {
			staged();
			kill();
			expect(run(updateCaddyScript).stdout).toBe(`Caddy runs ${NEW}`);
			expect(serving()).toBe("new running always");
			expect(leftovers()).toEqual([]);
		},
	);

	it("update: keeps a new Caddy that was killed after it took over", () => {
		staged();
		move(CADDY, `${CADDY}-previous`);
		move(`${CADDY}-next`, CADDY);
		put(`${CADDY}.restart`, "always");
		put(`${CADDY}.image`, NEW);
		expect(run(updateCaddyScript).stdout).toBe(`Caddy already runs ${NEW}`);
		expect(leftovers()).toEqual([]);
	});
});
