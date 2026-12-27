import { paths } from "@dokploy/server/constants";
import { db } from "@dokploy/server/db";
import {
	caddyFilePath,
	removeCaddyFile,
	saveCaddyFile,
} from "@dokploy/server/utils/caddy/files";
import { ExecError } from "@dokploy/server/utils/process/ExecError";
import {
	execAsyncRemote,
	writeFileRemote,
} from "@dokploy/server/utils/process/execAsync";
import { beforeEach, expect, it, vi } from "vitest";

vi.mock("@dokploy/server/utils/process/execAsync", async () => {
	const { ExecError: RealExecError } = await import(
		"@dokploy/server/utils/process/ExecError"
	);
	return {
		ExecError: RealExecError,
		execAsync: vi.fn(),
		execAsyncRemote: vi.fn(),
		writeFileRemote: vi.fn(),
	};
});
vi.mock("@dokploy/server/services/web-server-settings", async (original) => ({
	...(await original<
		typeof import("@dokploy/server/services/web-server-settings")
	>()),
	getWebServerSettings: vi.fn(),
	getWebServerProvider: vi.fn(async () => "caddy"),
}));

const SERVER = "remote";
const root = paths(true).MAIN_CADDY_PATH;
const traefikRoot = paths(true).MAIN_TRAEFIK_PATH;
let caddyAccepts: boolean;
let written: Record<string, string>;
let links: Set<string>;
let noise: string;

beforeEach(() => {
	vi.clearAllMocks();
	caddyAccepts = true;
	written = {};
	links = new Set();
	noise = "";
	vi.mocked(db.query.domains.findMany).mockResolvedValue([]);
	vi.mocked(writeFileRemote).mockImplementation(async (_, file, content) => {
		written[file] = content;
	});
	vi.mocked(execAsyncRemote).mockImplementation(async (_, command) => {
		const kept = /; elif \[ -f (\S+) \]; then cp -p/.exec(command)?.[1];
		if (kept) {
			if (links.has(kept)) return { stdout: "other\n", stderr: "" };
			if (!(kept in written)) return { stdout: "none\n", stderr: "" };
			written[`${kept}.previous`] = written[kept] as string;
			return { stdout: `${noise}file\n`, stderr: "" };
		}
		const moved = /^mv -f (\S+) (\S+)$/.exec(command);
		if (moved?.[1] && moved[2]) {
			written[moved[2]] = written[moved[1]] as string;
			delete written[moved[1]];
		}
		const removed = /^rm -f (\S+)$/.exec(command)?.[1];
		if (removed) delete written[removed];
		if (command.includes("caddy reload") && !caddyAccepts) {
			throw new ExecError("failed", {
				command,
				stderr: "log line\nError: sites/custom.caddy:1: unrecognized directive",
			});
		}
		return { stdout: "", stderr: "" };
	});
});

const own = () =>
	Object.fromEntries(
		Object.entries(written).filter(([file]) => file !== `${root}/Caddyfile`),
	);

it("opens the Caddyfile and the files in global/ and sites/, nothing else", () => {
	for (const name of [
		"Caddyfile",
		"global/custom.caddy",
		"sites/my-site.caddy",
	]) {
		expect(caddyFilePath(`${root}/${name}`, SERVER)).toBe(`${root}/${name}`);
	}
	for (const path of [
		`${root}/data/caddy/certificates/x/x.key`,
		`${root}/config/caddy/autosave.json`,
		`${root}/sites/../data/x.caddy`,
		`${root}/sites/nested/x.caddy`,
		`${root}/sites/x.txt`,
		`${root}-backup/sites/x.caddy`,
		`${root}/Caddyfile.check`,
		`${root}/sites/x.caddy.previous`,
		`${root}/sites/.hidden.caddy`,
		"sites/x.caddy",
	]) {
		expect(() => caddyFilePath(path, SERVER)).toThrow("can be opened here");
	}
	// However a path is spelled, it is the file it resolves to that counts.
	expect(caddyFilePath(`${root}/data/../sites/x.caddy`, SERVER)).toBe(
		`${root}/sites/x.caddy`,
	);
	expect(() =>
		caddyFilePath(`${traefikRoot}/../caddy/data/x.key`, SERVER),
	).toThrow("can be opened here");
});

it("puts the previous content back when Caddy rejects a save", async () => {
	const file = `${root}/sites/custom.caddy`;
	written[file] = "previous content";
	caddyAccepts = false;
	await expect(saveCaddyFile(file, "broken", SERVER)).rejects.toThrow(
		"Error: sites/custom.caddy:1: unrecognized directive",
	);
	expect(own()).toEqual({ [file]: "previous content" });
	caddyAccepts = true;
	await saveCaddyFile(file, "mine.test {\n}", SERVER);
	expect(own()).toEqual({ [file]: "mine.test {\n}" });
	await expect(saveCaddyFile(`${root}/Caddyfile`, "x", SERVER)).rejects.toThrow(
		"regenerates",
	);
});

it("leaves no file behind when Caddy rejects a new one", async () => {
	const file = `${root}/global/new.caddy`;
	caddyAccepts = false;
	await expect(saveCaddyFile(file, "broken", SERVER)).rejects.toThrow(
		"the file was left as it was",
	);
	expect(file in written).toBe(false);
});

it("deletes a file, and puts it back when Caddy rejects the result", async () => {
	const file = `${root}/sites/custom.caddy`;
	written[file] = "mine.test {\n}";
	caddyAccepts = false;
	await expect(removeCaddyFile(file, SERVER)).rejects.toThrow(
		"the file was left as it was",
	);
	expect(own()).toEqual({ [file]: "mine.test {\n}" });
	caddyAccepts = true;
	await removeCaddyFile(file, SERVER);
	expect(own()).toEqual({});
	await expect(removeCaddyFile(`${root}/Caddyfile`, SERVER)).rejects.toThrow(
		"regenerates",
	);
	await expect(
		removeCaddyFile(`${root}/data/caddy/x.key`, SERVER),
	).rejects.toThrow("can be opened here");
});

it("changes nothing through a link or on an answer it cannot read", async () => {
	const file = `${root}/sites/custom.caddy`;
	written[file] = "mine.test {\n}";
	links.add(file);
	await expect(removeCaddyFile(file, SERVER)).rejects.toThrow("not links");
	await expect(saveCaddyFile(file, "x", SERVER)).rejects.toThrow("not links");
	links.clear();
	noise = "Welcome to this server\n";
	await expect(removeCaddyFile(file, SERVER)).rejects.toThrow(
		"did not say whether this file exists",
	);
	expect(own()).toEqual({ [file]: "mine.test {\n}" });
	expect(writeFileRemote).not.toHaveBeenCalled();
});
