import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	execAsync: vi.fn(),
	reloginAllRegistries: vi.fn(),
	reloadDockerResource: vi.fn(async () => {}),
	assertDokployReloadSupported: vi.fn(),
}));

vi.mock("@dokploy/server/constants", async (importOriginal) => ({
	...(await importOriginal<typeof import("@dokploy/server/constants")>()),
	IS_CLOUD: false,
	paths: () => ({ BASE_PATH: "/etc/dokploy" }),
}));

vi.mock("@dokploy/server/services/registry", () => ({
	reloginAllRegistries: mocks.reloginAllRegistries,
}));

vi.mock("@dokploy/server/services/settings", () => ({
	reloadDockerResource: mocks.reloadDockerResource,
	assertDokployReloadSupported: mocks.assertDokployReloadSupported,
}));

vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	execAsync: mocks.execAsync,
}));

import { restoreWebServerBackup } from "@dokploy/server/utils/restore/web-server";

const destination = {
	bucket: "bucket",
	accessKey: "key",
	secretAccessKey: "secret",
	region: "us-east-1",
	endpoint: "https://s3.example.com",
	provider: "AWS",
	encryptionEnabled: false,
	encryptionKey: null,
	additionalFlags: [],
} as never;

const isDestructive = (command: string) =>
	command.includes("rsync") ||
	command.includes("pg_terminate_backend") ||
	command.includes("DROP SCHEMA");

const runRestore = async (respond: (command: string) => string) => {
	const commands: string[] = [];
	mocks.execAsync.mockImplementation(async (command: string) => {
		commands.push(command);
		return { stdout: respond(command), stderr: "" };
	});
	const outcome = await restoreWebServerBackup(
		destination,
		"some-other-archive.zip",
		() => {},
	).then(
		() => "restored",
		() => "rejected",
	);
	return { commands, outcome };
};

describe("web-server restore validates before it wipes", () => {
	beforeEach(() => {
		mocks.execAsync.mockReset();
		mocks.reloadDockerResource.mockClear();
	});

	it("does not wipe BASE_PATH when the archive has no database dump", async () => {
		const { commands, outcome } = await runRestore((command) =>
			command.startsWith("docker ps") ? "abc123\n" : "",
		);

		expect(outcome).toBe("rejected");
		expect(commands.filter(isDestructive)).toEqual([]);
	});

	it("does not wipe BASE_PATH when the dokploy postgres container is not running", async () => {
		const { commands, outcome } = await runRestore((command) => {
			if (command.startsWith("ls ") && command.includes("database.sql"))
				return "/tmp/x/database.sql\n";
			if (command.includes("filesystem"))
				return "drwxr-xr-x 2 root root 4096 Jan 1 00:00 /tmp/x/filesystem\n";
			return "";
		});

		expect(outcome).toBe("rejected");
		expect(commands.some((command) => command.startsWith("docker ps"))).toBe(
			true,
		);
		expect(commands.filter(isDestructive)).toEqual([]);
	});

	it("does not wipe BASE_PATH when the database dump is not a valid backup", async () => {
		const { commands, outcome } = await runRestore((command) => {
			if (command.startsWith("docker ps")) return "abc123\n";
			if (command.startsWith("ls ") && command.includes("database.sql"))
				return "/tmp/x/database.sql\n";
			if (command.includes("filesystem"))
				return "drwxr-xr-x 2 root root 4096 Jan 1 00:00 /tmp/x/filesystem\n";
			if (command.includes("pg_restore"))
				throw new Error(
					"pg_restore: error: input file does not appear to be a valid archive",
				);
			return "";
		});

		expect(outcome).toBe("rejected");
		expect(commands.filter(isDestructive)).toEqual([]);
	});

	it("does not wipe BASE_PATH when the archive has no filesystem backup", async () => {
		const { commands, outcome } = await runRestore((command) => {
			if (command.startsWith("docker ps")) return "abc123\n";
			if (command.startsWith("ls ") && command.includes("database.sql"))
				return "/tmp/x/database.sql\n";
			return "";
		});

		expect(outcome).toBe("rejected");
		expect(commands.filter(isDestructive)).toEqual([]);
	});

	it("does not wipe BASE_PATH when filesystem is a file, not a directory", async () => {
		const { commands, outcome } = await runRestore((command) => {
			if (command.startsWith("docker ps")) return "abc123\n";
			if (command.startsWith("ls ") && command.includes("database.sql"))
				return "/tmp/x/database.sql\n";
			if (command.includes("filesystem"))
				return "-rw-r--r-- 1 root root 123 Jan 1 00:00 /tmp/x/filesystem\n";
			return "";
		});

		expect(outcome).toBe("rejected");
		expect(commands.filter(isDestructive)).toEqual([]);
	});

	const validArchive = (command: string) => {
		if (command.startsWith("docker ps")) return "abc123\n";
		if (command.startsWith("ls ") && command.includes("database.sql"))
			return "/tmp/x/database.sql\n";
		if (command.startsWith("ls ") && command.includes("filesystem"))
			return "drwxr-xr-x 2 root root 4096 Jan 1 00:00 /tmp/x/filesystem\n";
		return "";
	};

	it("restores a valid archive, database first, then restarts Dokploy", async () => {
		vi.useFakeTimers();
		try {
			const { commands, outcome } = await runRestore(validArchive);

			expect(outcome).toBe("restored");
			expect(commands.filter(isDestructive)).toEqual([
				expect.stringContaining("pg_terminate_backend"),
				expect.stringContaining("--single-transaction"),
				expect.stringContaining("rsync -a --checksum --delete"),
			]);
			expect(mocks.reloadDockerResource).not.toHaveBeenCalled();
			await vi.runAllTimersAsync();
			expect(mocks.reloadDockerResource).toHaveBeenCalledExactlyOnceWith(
				"dokploy",
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it("never drops the database, its lease connection or BASE_PATH", async () => {
		vi.useFakeTimers();
		try {
			const { commands } = await runRestore(validArchive);

			expect(commands.join("\n")).not.toContain("DROP DATABASE");
			expect(commands.join("\n")).not.toContain('rm -rf "/etc/dokploy');
			expect(
				commands.find((command) => command.includes("pg_terminate_backend")),
			).toContain("l.objid = 2026082701");
		} finally {
			vi.useRealTimers();
		}
	});

	it("leaves the files alone when the database restore fails", async () => {
		const { commands, outcome } = await runRestore((command) => {
			if (command.includes("--single-transaction"))
				throw new Error("server closed the connection");
			return validArchive(command);
		});

		expect(outcome).toBe("rejected");
		expect(commands.some((command) => command.includes("rsync"))).toBe(false);
		expect(mocks.reloadDockerResource).not.toHaveBeenCalled();
	});

	it("asks for a restart where the panel may not restart Dokploy", async () => {
		mocks.assertDokployReloadSupported.mockImplementationOnce(() => {
			throw new Error("governed install");
		});
		vi.useFakeTimers();
		try {
			const { outcome } = await runRestore(validArchive);
			await vi.runAllTimersAsync();
			expect(outcome).toBe("restored");
			expect(mocks.reloadDockerResource).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});
});
