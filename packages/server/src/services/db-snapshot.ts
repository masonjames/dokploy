import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
	chmod,
	type FileHandle,
	lstat,
	mkdir,
	open,
	readdir,
	rename,
	unlink,
} from "node:fs/promises";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import {
	IMMUTABLE_RELEASE_WORKER_LOCK,
	IS_CLOUD,
	IS_DEMO,
	paths,
} from "@dokploy/server/constants";
import { TRPCError } from "@trpc/server";
import { z } from "zod";

export const snapshotIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{7,63}$/);
export const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

export const createDatabaseSnapshotInputSchema = z
	.object({
		snapshotId: snapshotIdSchema.optional(),
	})
	.strict()
	.optional();

export const restoreDatabaseSnapshotInputSchema = z
	.object({
		snapshotId: snapshotIdSchema,
		expectedSha256: sha256Schema,
	})
	.strict();

export const deleteDatabaseSnapshotInputSchema = z
	.object({
		snapshotId: snapshotIdSchema,
	})
	.strict();

export const databaseSnapshotMetadataSchema = z
	.object({
		snapshotId: snapshotIdSchema,
		sha256: sha256Schema,
		bytes: z.number().int().positive(),
		createdAt: z.string().min(1),
		postgresSystemId: z.string().regex(/^[0-9]+$/),
		dokployVersion: z.string().min(1).optional(),
	})
	.strict();

export type DatabaseSnapshotMetadata = z.infer<
	typeof databaseSnapshotMetadataSchema
>;

export type DbSnapshotCommandResult = {
	exitCode: number;
	stdout: Buffer;
};

export interface DbSnapshotSpawnHandle {
	stdin: Writable;
	stdout: Readable;
	done: Promise<number>;
	kill: (signal?: NodeJS.Signals) => void;
}

export interface DbSnapshotRunner {
	exec(args: string[], timeoutMs: number): Promise<DbSnapshotCommandResult>;
	spawn(args: string[]): DbSnapshotSpawnHandle;
}

export interface DbSnapshotOptions {
	dir?: string;
	runner?: DbSnapshotRunner;
	isCloud?: boolean;
	isDemo?: boolean;
	dokployVersion?: string;
	staleLockMs?: number;
	commandTimeoutMs?: number;
	restoreTimeoutMs?: number;
}

const PGDMP_MAGIC = Buffer.from("PGDMP", "ascii");
const MAX_EXEC_STDOUT_BYTES = 1024 * 1024;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const DEFAULT_RESTORE_TIMEOUT_MS = 600_000;
const DEFAULT_STALE_LOCK_MS = 15 * 60 * 1000;
const DUMP_READ_CHUNK_BYTES = 64 * 1024;
const TMP_PREFIX = ".tmp-";
const LOCK_FILE_NAME = ".lock";
const CONTAINER_ID_REGEX = /^[0-9a-f]{12,64}$/;
const POSTGRES_SYSTEM_ID_REGEX = /^[0-9]+$/;

export const DOKPLOY_RESET_SQL =
	"DO $$ DECLARE s text; BEGIN FOR s IN SELECT nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema' LOOP EXECUTE format('DROP SCHEMA %I CASCADE', s); END LOOP; CREATE SCHEMA public; END $$;";

// Dokploy exits when it loses its release worker's connection, which would end
// this restore too. That connection holds only an advisory lock.
export const TERMINATE_OTHERS_SQL = `SELECT pg_terminate_backend(pid) FROM pg_stat_activity a WHERE datname = 'dokploy' AND pid <> pg_backend_pid() AND NOT EXISTS (SELECT 1 FROM pg_locks l WHERE l.pid = a.pid AND l.locktype = 'advisory' AND l.classid = 0 AND l.objid = ${IMMUTABLE_RELEASE_WORKER_LOCK})`;

const refuse = (message: string, code: TRPCError["code"] = "BAD_REQUEST") =>
	new TRPCError({ code, message });

const errnoCode = (error: unknown): string | undefined =>
	error && typeof error === "object" && "code" in error
		? String((error as { code: unknown }).code)
		: undefined;

const defaultDbSnapshotRunner: DbSnapshotRunner = {
	exec(args, timeoutMs) {
		return new Promise((resolve, reject) => {
			const child = spawn("docker", args, {
				stdio: ["ignore", "pipe", "ignore"],
			});
			const chunks: Buffer[] = [];
			let totalBytes = 0;
			let timedOut = false;
			let settled = false;

			const finish = (fn: () => void) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				fn();
			};

			const timer = setTimeout(() => {
				timedOut = true;
				child.kill("SIGKILL");
			}, timeoutMs);
			timer.unref?.();

			child.stdout.on("data", (chunk: Buffer) => {
				totalBytes += chunk.length;
				if (totalBytes <= MAX_EXEC_STDOUT_BYTES) {
					chunks.push(chunk);
				} else {
					child.kill("SIGKILL");
				}
			});
			child.stdout.on("error", () => {});

			child.on("error", () => {
				finish(() =>
					reject(
						refuse(
							"Failed to invoke database snapshot command",
							"INTERNAL_SERVER_ERROR",
						),
					),
				);
			});

			child.on("close", (code) => {
				if (timedOut) {
					finish(() =>
						reject(
							refuse(
								"Database snapshot command timed out",
								"INTERNAL_SERVER_ERROR",
							),
						),
					);
					return;
				}
				if (totalBytes > MAX_EXEC_STDOUT_BYTES) {
					finish(() =>
						reject(
							refuse(
								"Database snapshot command output exceeded limit",
								"INTERNAL_SERVER_ERROR",
							),
						),
					);
					return;
				}
				finish(() =>
					resolve({
						exitCode: code ?? 1,
						stdout: Buffer.concat(chunks),
					}),
				);
			});
		});
	},

	spawn(args) {
		const child = spawn("docker", args, {
			stdio: ["pipe", "pipe", "ignore"],
		});
		child.stdin.on("error", () => {});
		child.stdout.on("error", () => {});
		const done = new Promise<number>((resolve, reject) => {
			child.on("error", () => {
				reject(
					refuse(
						"Failed to invoke database snapshot process",
						"INTERNAL_SERVER_ERROR",
					),
				);
			});
			child.on("close", (code) => {
				resolve(code ?? 1);
			});
		});
		// Callers await this only after streaming. Until then a failed start must
		// not become an unhandled rejection, which ends restore-db-snapshot.
		done.catch(() => {});
		return {
			stdin: child.stdin,
			stdout: child.stdout,
			done,
			kill: (signal = "SIGKILL") => {
				if (child.exitCode === null) {
					child.kill(signal);
				}
			},
		};
	},
};

const resolveSnapshotDir = (options?: DbSnapshotOptions) =>
	options?.dir ||
	process.env.DOKPLOY_DB_SNAPSHOT_DIR ||
	join(paths().BASE_PATH, "db-snapshots");

const assertSelfHosted = (options?: DbSnapshotOptions) => {
	const isCloud = options?.isCloud ?? IS_CLOUD;
	const isDemo = options?.isDemo ?? IS_DEMO;
	if (isCloud || isDemo) {
		throw refuse("Database snapshots are not available on this instance");
	}
};

const assertDirectoryIsReal = async (dir: string): Promise<boolean> => {
	try {
		const st = await lstat(dir);
		if (st.isSymbolicLink() || !st.isDirectory()) {
			throw refuse(
				"Snapshot directory must be a non-symlink directory",
				"INTERNAL_SERVER_ERROR",
			);
		}
		return true;
	} catch (error) {
		if (errnoCode(error) === "ENOENT") return false;
		if (error instanceof TRPCError) throw error;
		throw refuse(
			"Unable to inspect snapshot directory",
			"INTERNAL_SERVER_ERROR",
		);
	}
};

const ensureSnapshotDir = async (dir: string): Promise<string> => {
	const exists = await assertDirectoryIsReal(dir);
	try {
		if (!exists) {
			await mkdir(dir, { recursive: true, mode: 0o700 });
			await assertDirectoryIsReal(dir);
		}
		await chmod(dir, 0o700);
	} catch (error) {
		if (error instanceof TRPCError) throw error;
		throw refuse(
			"Unable to prepare snapshot directory",
			"INTERNAL_SERVER_ERROR",
		);
	}
	return dir;
};

const fsyncDirBestEffort = async (dir: string) => {
	let handle: FileHandle | undefined;
	try {
		handle = await open(dir, constants.O_RDONLY);
		await handle.sync();
	} catch {
		// Directory fsync may be unsupported on some platforms/filesystems.
	} finally {
		await handle?.close().catch(() => {});
	}
};

const artifactPaths = (dir: string, snapshotId: string) => ({
	dumpPath: join(dir, `${snapshotId}.dump`),
	jsonPath: join(dir, `${snapshotId}.json`),
	tmpDumpPath: join(dir, `${TMP_PREFIX}${snapshotId}.dump`),
	tmpJsonPath: join(dir, `${TMP_PREFIX}${snapshotId}.json`),
});

// In-process async mutex so concurrent calls in one process serialize cleanly.
let mutexTail: Promise<void> = Promise.resolve();

const withProcessMutex = async <T>(fn: () => Promise<T>): Promise<T> => {
	const prev = mutexTail;
	let release: () => void = () => {};
	mutexTail = new Promise<void>((resolve) => {
		release = resolve;
	});
	await prev;
	try {
		return await fn();
	} finally {
		release();
	}
};

const acquireLockFile = async (
	dir: string,
	staleLockMs: number,
): Promise<string> => {
	const lockPath = join(dir, LOCK_FILE_NAME);
	const flags =
		constants.O_WRONLY |
		constants.O_CREAT |
		constants.O_EXCL |
		(constants.O_NOFOLLOW ?? 0);

	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const handle = await open(lockPath, flags, 0o600);
			try {
				await handle.writeFile(`${process.pid}\n${Date.now()}\n`, "utf8");
				await handle.sync();
			} finally {
				await handle.close();
			}
			return lockPath;
		} catch (error) {
			if (errnoCode(error) !== "EEXIST") {
				if (errnoCode(error) === "ELOOP") {
					throw refuse(
						"Snapshot lock file must not be a symlink",
						"INTERNAL_SERVER_ERROR",
					);
				}
				throw refuse(
					"Unable to acquire database snapshot lock",
					"INTERNAL_SERVER_ERROR",
				);
			}
			const st = await lstat(lockPath).catch((err) => {
				if (errnoCode(err) === "ENOENT") return null;
				throw refuse(
					"Unable to inspect database snapshot lock",
					"INTERNAL_SERVER_ERROR",
				);
			});
			if (!st) continue;
			if (st.isSymbolicLink() || !st.isFile()) {
				throw refuse(
					"Snapshot lock file must be a regular file",
					"INTERNAL_SERVER_ERROR",
				);
			}
			if (attempt === 0 && Date.now() - st.mtimeMs > staleLockMs) {
				await unlink(lockPath).catch(() => {});
				continue;
			}
			throw refuse(
				"Another database snapshot operation is in progress",
				"CONFLICT",
			);
		}
	}
	throw refuse(
		"Another database snapshot operation is in progress",
		"CONFLICT",
	);
};

const withSnapshotLock = async <T>(
	options: DbSnapshotOptions | undefined,
	ensureDir: boolean,
	fn: (dir: string, exists: boolean) => Promise<T>,
): Promise<T> => {
	return withProcessMutex(async () => {
		const dir = resolveSnapshotDir(options);
		const exists = ensureDir
			? (await ensureSnapshotDir(dir), true)
			: await assertDirectoryIsReal(dir);
		if (!exists) {
			return fn(dir, false);
		}
		const lockPath = await acquireLockFile(
			dir,
			options?.staleLockMs ?? DEFAULT_STALE_LOCK_MS,
		);
		try {
			return await fn(dir, true);
		} finally {
			await unlink(lockPath).catch(() => {});
		}
	});
};

const readSnapshotDir = async (dir: string): Promise<string[]> => {
	try {
		return await readdir(dir);
	} catch (error) {
		if (error instanceof TRPCError) throw error;
		throw refuse("Unable to list snapshot directory", "INTERNAL_SERVER_ERROR");
	}
};

const sweepTempFiles = async (dir: string) => {
	const entries = await readSnapshotDir(dir);
	for (const entry of entries) {
		if (!entry.startsWith(TMP_PREFIX)) continue;
		await unlink(join(dir, entry)).catch(() => {});
	}
};

const openRegularRead = async (
	filePath: string,
	notFoundMessage: string,
): Promise<{ handle: FileHandle; size: number }> => {
	const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
	let handle: FileHandle;
	try {
		handle = await open(filePath, flags);
	} catch (error) {
		const code = errnoCode(error);
		if (code === "ENOENT") {
			throw refuse(notFoundMessage, "NOT_FOUND");
		}
		if (code === "ELOOP") {
			throw refuse("Snapshot artifact must be a regular file");
		}
		throw refuse("Unable to read snapshot artifact", "INTERNAL_SERVER_ERROR");
	}
	try {
		const st = await handle.stat();
		if (!st.isFile()) {
			throw refuse("Snapshot artifact must be a regular file");
		}
		return { handle, size: st.size };
	} catch (error) {
		await handle.close().catch(() => {});
		throw error;
	}
};

const readMetadataFile = async (
	jsonPath: string,
	expectedId?: string,
): Promise<DatabaseSnapshotMetadata> => {
	const { handle } = await openRegularRead(jsonPath, "Snapshot not found");
	try {
		const raw = await handle.readFile("utf8");
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			throw refuse("Snapshot metadata is corrupted", "INTERNAL_SERVER_ERROR");
		}
		const validated = databaseSnapshotMetadataSchema.safeParse(parsed);
		if (!validated.success) {
			throw refuse("Snapshot metadata is invalid", "INTERNAL_SERVER_ERROR");
		}
		if (expectedId && validated.data.snapshotId !== expectedId) {
			throw refuse(
				"Snapshot metadata does not match ID",
				"INTERNAL_SERVER_ERROR",
			);
		}
		return validated.data;
	} finally {
		await handle.close().catch(() => {});
	}
};

const assertRegularIfExists = async (filePath: string) => {
	try {
		const st = await lstat(filePath);
		if (st.isSymbolicLink() || !st.isFile()) {
			throw refuse("Snapshot artifact must be a regular file");
		}
		return true;
	} catch (error) {
		if (errnoCode(error) === "ENOENT") return false;
		if (error instanceof TRPCError) throw error;
		throw refuse(
			"Unable to inspect snapshot artifact",
			"INTERNAL_SERVER_ERROR",
		);
	}
};

const inspectOpenDump = async (
	handle: FileHandle,
): Promise<{ bytes: number; sha256: string; hasMagic: boolean }> => {
	const hash = createHash("sha256");
	const buf = Buffer.allocUnsafe(DUMP_READ_CHUNK_BYTES);
	const header = Buffer.alloc(PGDMP_MAGIC.length);
	let headerFilled = 0;
	let bytes = 0;

	while (true) {
		let bytesRead: number;
		try {
			({ bytesRead } = await handle.read(buf, 0, buf.length, bytes));
		} catch {
			throw refuse("Unable to read snapshot artifact", "INTERNAL_SERVER_ERROR");
		}
		if (bytesRead === 0) break;
		const chunk = buf.subarray(0, bytesRead);
		hash.update(chunk);
		if (headerFilled < PGDMP_MAGIC.length) {
			const toCopy = Math.min(PGDMP_MAGIC.length - headerFilled, bytesRead);
			chunk.copy(header, headerFilled, 0, toCopy);
			headerFilled += toCopy;
		}
		bytes += bytesRead;
	}

	return {
		bytes,
		sha256: hash.digest("hex"),
		hasMagic: headerFilled === PGDMP_MAGIC.length && header.equals(PGDMP_MAGIC),
	};
};

const writeAll = (stream: Writable, chunk: Buffer): Promise<void> =>
	new Promise((resolve, reject) => {
		if (stream.destroyed || stream.writableEnded) {
			resolve();
			return;
		}
		const settle = (error?: Error) => {
			stream.removeListener("error", settle);
			stream.removeListener("drain", onDone);
			stream.removeListener("close", onDone);
			if (error) reject(error);
			else resolve();
		};
		const onDone = () => settle();
		stream.once("error", settle);
		// Node closes the stdin of a process that exits without "drain" or "error".
		stream.once("close", onDone);
		if (stream.write(chunk)) onDone();
		else stream.once("drain", onDone);
	});

const streamFileHandleToWritable = async (
	handle: FileHandle,
	target: Writable,
) => {
	const buf = Buffer.allocUnsafe(DUMP_READ_CHUNK_BYTES);
	let offset = 0;
	while (true) {
		const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
		if (bytesRead === 0) break;
		offset += bytesRead;
		if (target.destroyed || target.writableEnded) break;
		await writeAll(target, buf.subarray(0, bytesRead));
	}
};

const endWritable = (stream: Writable): Promise<void> =>
	new Promise((resolve) => {
		if (stream.destroyed || stream.writableEnded) {
			resolve();
			return;
		}
		stream.once("error", () => resolve());
		stream.end(() => resolve());
	});

const pinPostgresContainer = async (
	runner: DbSnapshotRunner,
	timeoutMs: number,
): Promise<{ containerId: string; postgresSystemId: string }> => {
	const ps = await runner.exec(
		[
			"ps",
			"-q",
			"--no-trunc",
			"--filter",
			"label=com.docker.swarm.service.name=dokploy-postgres",
		],
		timeoutMs,
	);
	if (ps.exitCode !== 0) {
		throw refuse(
			"Unable to locate dokploy-postgres container",
			"INTERNAL_SERVER_ERROR",
		);
	}
	const ids = ps.stdout
		.toString("utf8")
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	const containerId = ids[0];
	if (
		ids.length !== 1 ||
		!containerId ||
		!CONTAINER_ID_REGEX.test(containerId)
	) {
		throw refuse(
			"Expected exactly one running dokploy-postgres container",
			"PRECONDITION_FAILED",
		);
	}

	const identity = await runner.exec(
		[
			"exec",
			"-e",
			"PGOPTIONS=-c default_transaction_read_only=on",
			containerId,
			"psql",
			"-U",
			"dokploy",
			"-d",
			"dokploy",
			"-tAq",
			"-c",
			"SELECT system_identifier::text || '|' || current_database() FROM pg_control_system()",
		],
		timeoutMs,
	);
	if (identity.exitCode !== 0) {
		throw refuse(
			"Unable to verify dokploy-postgres identity",
			"INTERNAL_SERVER_ERROR",
		);
	}
	const parts = identity.stdout.toString("utf8").trim().split("|");
	const [postgresSystemId, databaseName] = parts;
	if (
		parts.length !== 2 ||
		!postgresSystemId ||
		!POSTGRES_SYSTEM_ID_REGEX.test(postgresSystemId) ||
		databaseName !== "dokploy"
	) {
		throw refuse(
			"Unexpected dokploy-postgres identity response",
			"INTERNAL_SERVER_ERROR",
		);
	}

	return { containerId, postgresSystemId };
};

export const createDatabaseSnapshot = async (
	input: { snapshotId?: string } = {},
	options?: DbSnapshotOptions,
): Promise<DatabaseSnapshotMetadata> => {
	assertSelfHosted(options);
	const parsed = createDatabaseSnapshotInputSchema.parse(input) ?? {};
	const snapshotId =
		parsed.snapshotId ?? `sw-snap-${randomBytes(8).toString("hex")}`;
	const runner = options?.runner ?? defaultDbSnapshotRunner;
	const commandTimeoutMs =
		options?.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;

	return withSnapshotLock(options, true, async (dir) => {
		await sweepTempFiles(dir);
		const { dumpPath, jsonPath, tmpDumpPath, tmpJsonPath } = artifactPaths(
			dir,
			snapshotId,
		);
		let renamedDump = false;

		try {
			const dumpExists = await assertRegularIfExists(dumpPath);
			const jsonExists = await assertRegularIfExists(jsonPath);
			if (dumpExists || jsonExists) {
				throw refuse("A snapshot with this ID already exists", "CONFLICT");
			}

			const { containerId, postgresSystemId } = await pinPostgresContainer(
				runner,
				commandTimeoutMs,
			);

			const createFlags =
				constants.O_WRONLY |
				constants.O_CREAT |
				constants.O_EXCL |
				(constants.O_NOFOLLOW ?? 0);

			let tmpDumpHandle: FileHandle | undefined;
			const hash = createHash("sha256");
			const header = Buffer.alloc(PGDMP_MAGIC.length);
			let headerFilled = 0;
			let bytes = 0;

			try {
				tmpDumpHandle = await open(tmpDumpPath, createFlags, 0o600);
				const dumpProc = runner.spawn([
					"exec",
					containerId,
					"pg_dump",
					"--format=custom",
					"--no-owner",
					"--no-privileges",
					"--lock-wait-timeout=30000",
					"-U",
					"dokploy",
					"-d",
					"dokploy",
				]);

				let dumpExited = false;
				const dumpTimer = setTimeout(() => {
					if (!dumpExited) dumpProc.kill("SIGKILL");
				}, commandTimeoutMs * 2);
				dumpTimer.unref?.();

				try {
					for await (const rawChunk of dumpProc.stdout) {
						const chunk = Buffer.isBuffer(rawChunk)
							? rawChunk
							: Buffer.from(rawChunk);
						if (chunk.length === 0) continue;
						await tmpDumpHandle.write(chunk, 0, chunk.length, bytes);
						hash.update(chunk);
						if (headerFilled < PGDMP_MAGIC.length) {
							const toCopy = Math.min(
								PGDMP_MAGIC.length - headerFilled,
								chunk.length,
							);
							chunk.copy(header, headerFilled, 0, toCopy);
							headerFilled += toCopy;
						}
						bytes += chunk.length;
					}
					const exitCode = await dumpProc.done.finally(() => {
						dumpExited = true;
					});
					if (exitCode !== 0) {
						throw refuse("Database dump failed", "INTERNAL_SERVER_ERROR");
					}
				} finally {
					clearTimeout(dumpTimer);
					if (!dumpExited) {
						dumpProc.kill("SIGKILL");
						await dumpProc.done.catch(() => {});
					}
				}

				if (
					bytes <= PGDMP_MAGIC.length ||
					headerFilled !== PGDMP_MAGIC.length ||
					!header.equals(PGDMP_MAGIC)
				) {
					throw refuse(
						"Database dump output is not a valid archive",
						"INTERNAL_SERVER_ERROR",
					);
				}

				await tmpDumpHandle.sync();
			} finally {
				await tmpDumpHandle?.close().catch(() => {});
			}

			// Verify archive structure with pg_restore --list using the temp file directly.
			const { handle: verifyHandle } = await openRegularRead(
				tmpDumpPath,
				"Snapshot temp file missing",
			);
			try {
				const listProc = runner.spawn([
					"exec",
					"-i",
					containerId,
					"pg_restore",
					"--list",
				]);
				let listExited = false;
				const listTimer = setTimeout(() => {
					if (!listExited) listProc.kill("SIGKILL");
				}, commandTimeoutMs);
				listTimer.unref?.();

				// Drain stdout so pg_restore never blocks on a full pipe.
				listProc.stdout.resume();
				try {
					await streamFileHandleToWritable(verifyHandle, listProc.stdin).catch(
						() => {},
					);
					await endWritable(listProc.stdin);
					const listExit = await listProc.done.finally(() => {
						listExited = true;
					});
					if (listExit !== 0) {
						throw refuse(
							"Database dump failed archive verification",
							"INTERNAL_SERVER_ERROR",
						);
					}
				} finally {
					clearTimeout(listTimer);
					if (!listExited) {
						listProc.kill("SIGKILL");
						await listProc.done.catch(() => {});
					}
				}
			} finally {
				await verifyHandle.close().catch(() => {});
			}

			const metadata: DatabaseSnapshotMetadata = {
				snapshotId,
				sha256: hash.digest("hex"),
				bytes,
				createdAt: new Date().toISOString(),
				postgresSystemId,
				...(options?.dokployVersion && {
					dokployVersion: options.dokployVersion,
				}),
			};

			const tmpJsonHandle = await open(tmpJsonPath, createFlags, 0o600);
			try {
				await tmpJsonHandle.writeFile(
					`${JSON.stringify(metadata, null, 2)}\n`,
					"utf8",
				);
				await tmpJsonHandle.sync();
			} finally {
				await tmpJsonHandle.close().catch(() => {});
			}

			await rename(tmpDumpPath, dumpPath);
			renamedDump = true;
			await rename(tmpJsonPath, jsonPath);
			await fsyncDirBestEffort(dir);

			return metadata;
		} catch (error) {
			if (renamedDump) {
				await unlink(dumpPath).catch(() => {});
			}
			if (error instanceof TRPCError) throw error;
			throw refuse(
				"Failed to create database snapshot",
				"INTERNAL_SERVER_ERROR",
			);
		} finally {
			await unlink(tmpDumpPath).catch(() => {});
			await unlink(tmpJsonPath).catch(() => {});
		}
	});
};

export const listDatabaseSnapshots = async (
	options?: DbSnapshotOptions,
): Promise<{ snapshots: DatabaseSnapshotMetadata[] }> => {
	const dir = resolveSnapshotDir(options);
	const exists = await assertDirectoryIsReal(dir);
	if (!exists) {
		return { snapshots: [] };
	}
	const entries = await readSnapshotDir(dir);
	const snapshots: DatabaseSnapshotMetadata[] = [];

	for (const entry of entries) {
		if (entry.startsWith(TMP_PREFIX) || !entry.endsWith(".json")) continue;
		const id = entry.slice(0, -".json".length);
		if (!snapshotIdSchema.safeParse(id).success) continue;
		const { dumpPath, jsonPath } = artifactPaths(dir, id);
		try {
			const dumpExists = await assertRegularIfExists(dumpPath);
			if (!dumpExists) continue;
			const metadata = await readMetadataFile(jsonPath, id);
			snapshots.push(metadata);
		} catch {
			// Skip unreadable, invalid, or symlinked entries without exposing paths.
		}
	}

	snapshots.sort((a, b) => {
		const timeDiff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
		if (timeDiff !== 0) return timeDiff;
		return b.snapshotId.localeCompare(a.snapshotId);
	});

	return { snapshots };
};

export const restoreDatabaseSnapshot = async (
	input: { snapshotId: string; expectedSha256: string },
	options?: DbSnapshotOptions,
): Promise<{ restored: true; snapshotId: string; sha256: string }> => {
	assertSelfHosted(options);
	const { snapshotId, expectedSha256 } =
		restoreDatabaseSnapshotInputSchema.parse(input);
	const runner = options?.runner ?? defaultDbSnapshotRunner;
	const commandTimeoutMs =
		options?.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
	const restoreTimeoutMs =
		options?.restoreTimeoutMs ?? DEFAULT_RESTORE_TIMEOUT_MS;

	return withSnapshotLock(options, false, async (dir, exists) => {
		if (!exists) {
			throw refuse("Snapshot not found", "NOT_FOUND");
		}
		const { dumpPath, jsonPath } = artifactPaths(dir, snapshotId);
		const metadata = await readMetadataFile(jsonPath, snapshotId);
		const { handle: dumpHandle, size } = await openRegularRead(
			dumpPath,
			"Snapshot not found",
		);

		try {
			if (size !== metadata.bytes || size <= PGDMP_MAGIC.length) {
				throw refuse("Snapshot file size does not match metadata");
			}
			const inspected = await inspectOpenDump(dumpHandle);
			if (!inspected.hasMagic) {
				throw refuse("Snapshot file is not a valid archive");
			}
			if (inspected.bytes !== metadata.bytes) {
				throw refuse("Snapshot file size does not match metadata");
			}
			if (inspected.sha256 !== metadata.sha256) {
				throw refuse("Snapshot checksum does not match metadata");
			}
			if (inspected.sha256 !== expectedSha256) {
				throw refuse("Snapshot checksum does not match expected checksum");
			}

			const { containerId, postgresSystemId } = await pinPostgresContainer(
				runner,
				commandTimeoutMs,
			);
			if (postgresSystemId !== metadata.postgresSystemId) {
				throw refuse(
					"Snapshot belongs to a different PostgreSQL cluster",
					"CONFLICT",
				);
			}

			const terminate = await runner.exec(
				[
					"exec",
					containerId,
					"psql",
					"-U",
					"dokploy",
					"-d",
					"dokploy",
					"-v",
					"ON_ERROR_STOP=1",
					"-tAq",
					"-c",
					TERMINATE_OTHERS_SQL,
				],
				commandTimeoutMs,
			);
			if (terminate.exitCode !== 0) {
				throw refuse(
					"Failed to terminate active database sessions",
					"INTERNAL_SERVER_ERROR",
				);
			}

			const pgRestore = runner.spawn([
				"exec",
				"-i",
				containerId,
				"pg_restore",
				"--no-owner",
				"--no-privileges",
				"-f",
				"-",
			]);
			const psql = runner.spawn([
				"exec",
				"-i",
				containerId,
				"psql",
				"-U",
				"dokploy",
				"-d",
				"dokploy",
				"-v",
				"ON_ERROR_STOP=1",
			]);
			psql.stdout.resume();

			let timedOut = false;
			let restoreDone = false;
			const timer = setTimeout(() => {
				timedOut = true;
				pgRestore.kill("SIGKILL");
				psql.kill("SIGKILL");
			}, restoreTimeoutMs);
			timer.unref?.();

			// If psql exits early while pg_restore is running, stop pg_restore.
			void psql.done.then(
				() => {
					if (!restoreDone) pgRestore.kill("SIGKILL");
				},
				() => {
					if (!restoreDone) pgRestore.kill("SIGKILL");
				},
			);

			try {
				// pg_restore -f - resets statement_timeout/lock_timeout to 0 after DROP SCHEMA,
				// so the 600s process kill timer above is the real overall bound.
				const preamble = `BEGIN;\nSET LOCAL lock_timeout = '30s';\nSET LOCAL statement_timeout = '540s';\n${DOKPLOY_RESET_SQL}\n`;
				await writeAll(psql.stdin, Buffer.from(preamble, "utf8"));

				// Caught here, not where it is awaited: psql can exit long before that,
				// and an unhandled rejection ends restore-db-snapshot. psql's exit
				// code reports the failure.
				const pipePromise = (async () => {
					for await (const rawChunk of pgRestore.stdout) {
						const chunk = Buffer.isBuffer(rawChunk)
							? rawChunk
							: Buffer.from(rawChunk);
						if (chunk.length === 0) continue;
						await writeAll(psql.stdin, chunk);
					}
				})().catch(() => {});

				await streamFileHandleToWritable(dumpHandle, pgRestore.stdin).catch(
					() => {},
				);
				await endWritable(pgRestore.stdin);

				const [restoreExit] = await Promise.all([
					pgRestore.done.finally(() => {
						restoreDone = true;
					}),
					pipePromise,
				]);

				if (timedOut) {
					throw refuse(
						"Database snapshot restore timed out",
						"INTERNAL_SERVER_ERROR",
					);
				}

				if (restoreExit !== 0) {
					await writeAll(
						psql.stdin,
						Buffer.from("\nROLLBACK;\n", "utf8"),
					).catch(() => {});
				} else {
					await writeAll(psql.stdin, Buffer.from("\nCOMMIT;\n", "utf8")).catch(
						() => {},
					);
				}
				await endWritable(psql.stdin);
				const psqlExit = await psql.done;

				if (timedOut) {
					throw refuse(
						"Database snapshot restore timed out",
						"INTERNAL_SERVER_ERROR",
					);
				}

				// Check psql first so a lock_timeout or dropped DB connection reports
				// a transaction failure rather than a misleading archive read error.
				if (psqlExit !== 0) {
					throw refuse(
						"Database snapshot restore transaction failed",
						"INTERNAL_SERVER_ERROR",
					);
				}

				if (restoreExit !== 0) {
					throw refuse(
						"Failed to read database snapshot during restore",
						"INTERNAL_SERVER_ERROR",
					);
				}
			} catch (error) {
				pgRestore.kill("SIGKILL");
				psql.kill("SIGKILL");
				if (error instanceof TRPCError) throw error;
				throw refuse(
					"Database snapshot restore failed",
					"INTERNAL_SERVER_ERROR",
				);
			} finally {
				clearTimeout(timer);
			}

			return {
				restored: true as const,
				snapshotId,
				sha256: inspected.sha256,
			};
		} finally {
			await dumpHandle.close().catch(() => {});
		}
	});
};

export const deleteDatabaseSnapshot = async (
	input: { snapshotId: string },
	options?: DbSnapshotOptions,
): Promise<{ deleted: boolean; snapshotId: string }> => {
	const { snapshotId } = deleteDatabaseSnapshotInputSchema.parse(input);
	return withSnapshotLock(options, false, async (dir, exists) => {
		if (!exists) {
			return { deleted: false, snapshotId };
		}
		const { dumpPath, jsonPath } = artifactPaths(dir, snapshotId);
		const dumpExists = await assertRegularIfExists(dumpPath);
		const jsonExists = await assertRegularIfExists(jsonPath);

		let deleted = false;
		if (jsonExists) {
			try {
				await unlink(jsonPath);
				deleted = true;
			} catch (err) {
				if (errnoCode(err) !== "ENOENT") {
					throw refuse(
						"Unable to delete snapshot artifact",
						"INTERNAL_SERVER_ERROR",
					);
				}
			}
		}
		if (dumpExists) {
			try {
				await unlink(dumpPath);
				deleted = true;
			} catch (err) {
				if (errnoCode(err) !== "ENOENT") {
					throw refuse(
						"Unable to delete snapshot artifact",
						"INTERNAL_SERVER_ERROR",
					);
				}
			}
		}
		return { deleted, snapshotId };
	});
};
