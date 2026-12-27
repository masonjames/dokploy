import { basename, resolve } from "node:path";
import { paths } from "@dokploy/server/constants";
import { getWebServerProvider } from "@dokploy/server/services/web-server-settings";
import { TRPCError } from "@trpc/server";
import { quote } from "shell-quote";
import {
	applyCaddy,
	caddySwitch,
	runOn,
	withCaddyQueue,
	writeOn,
} from "./sync";

// The admin's side of Caddy's folder. data/ and config/ next to it hold
// private keys and must never be listed, read or written through the browser.
const EDITABLE = /^(Caddyfile|(global|sites)\/[\w.-]+\.caddy)$/;

const refuse = (message: string) =>
	new TRPCError({ code: "BAD_REQUEST", message });

// Resolved first, so that a relative path or one with dots in it cannot name
// a file in Caddy's folder without being recognised as one.
const nameInCaddyFolder = (file: string, serverId?: string | null) => {
	const root = `${paths(!!serverId).MAIN_CADDY_PATH}/`;
	const resolved = resolve(file);
	return resolved.startsWith(root) ? resolved.slice(root.length) : null;
};

export const isCaddyPath = (file: string, serverId?: string | null) =>
	nameInCaddyFolder(file, serverId) !== null;

/**
 * The full path of a file inside Caddy's folder that the file browser may
 * open. Anything else under that folder is refused, whatever the path looks
 * like.
 */
export const caddyFilePath = (file: string, serverId?: string | null) => {
	const name = nameInCaddyFolder(file, serverId);
	if (name === null || !EDITABLE.test(name)) {
		throw refuse(
			"Only the Caddyfile and the files in global/ and sites/ can be opened here",
		);
	}
	return `${paths(!!serverId).MAIN_CADDY_PATH}/${name}`;
};

export const listCaddyFiles = async (serverId?: string | null) => {
	const root = paths(!!serverId).MAIN_CADDY_PATH;
	const { stdout } = await runOn(
		serverId,
		`cd ${quote([root])} && ls -1 global/*.caddy sites/*.caddy 2>/dev/null; true`,
	);
	const names = stdout.split("\n").filter((name) => EDITABLE.test(name));
	const file = (name: string) => ({
		id: `${root}/${name}`,
		name: basename(name),
		type: "file" as const,
	});
	return [
		file("Caddyfile"),
		...["global", "sites"].map((folder) => ({
			id: `${root}/${folder}`,
			name: folder,
			type: "directory" as const,
			children: names.filter((name) => name.startsWith(`${folder}/`)).map(file),
		})),
	];
};

// What the file holds now, or null when there is none. Read in one command,
// because a remote `cat` cannot tell an empty file from a missing one. The
// marker is matched without its newline, in case the output arrives trimmed.
const readOwnFile = async (target: string, serverId?: string | null) => {
	const { stdout } = await runOn(
		serverId,
		`if [ -e ${quote([target])} ]; then echo 1; cat ${quote([target])}; else echo 0; fi`,
	);
	return stdout.startsWith("1") ? stdout.slice(2) : null;
};

/**
 * Changes one of the admin's files and has Caddy load the result. If Caddy
 * rejects it, the file is put back as it was, so that nobody can leave a file
 * behind that blocks every later configuration change on the server.
 */
const changeCaddyFile = async (
	file: string,
	content: string | null,
	serverId?: string | null,
) => {
	const target = caddyFilePath(file, serverId);
	if (target === `${paths(!!serverId).MAIN_CADDY_PATH}/Caddyfile`) {
		throw refuse(
			"Dokploy regenerates the Caddyfile on every change. Your own configuration goes in global/ and sites/",
		);
	}
	if ((await getWebServerProvider(serverId)) !== "caddy") {
		throw refuse("This server runs Traefik, so Caddy's files are not in use");
	}
	// The switch holds the queue for minutes, and may leave no Caddy to ask.
	if (caddySwitch(serverId)?.status === "running") {
		throw refuse(
			"A switch is running on this server. Try again when it is done",
		);
	}
	const put = (value: string | null) =>
		value === null
			? runOn(serverId, `rm -f ${quote([target])}`)
			: writeOn(serverId, target, value);
	// In the queue, so that no sync and no other change runs between the write
	// and Caddy's answer.
	await withCaddyQueue(serverId, async () => {
		const previous = await readOwnFile(target, serverId);
		await put(content);
		try {
			await applyCaddy(serverId, true);
		} catch (error) {
			await put(previous);
			throw refuse(
				`Caddy did not accept this, so the file was left as it was. ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	});
};

export const saveCaddyFile = (
	file: string,
	content: string,
	serverId?: string | null,
) => changeCaddyFile(file, content, serverId);

export const removeCaddyFile = (file: string, serverId?: string | null) =>
	changeCaddyFile(file, null, serverId);
