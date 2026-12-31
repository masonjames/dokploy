import { createHash } from "node:crypto";
import {
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { API_KEY_DB_SNAPSHOT_ROLE } from "@dokploy/server/lib/access-control";
import {
	createDatabaseSnapshot,
	type DbSnapshotCommandResult,
	type DbSnapshotRunner,
	type DbSnapshotSpawnHandle,
	DOKPLOY_RESET_SQL,
	deleteDatabaseSnapshot,
	listDatabaseSnapshots,
	restoreDatabaseSnapshot,
} from "@dokploy/server/services/db-snapshot";
import { generateOpenApiDocument } from "@dokploy/trpc-openapi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	ownerId: "user-1",
	memberRole: "owner" as "owner" | "admin" | "member" | "observer",
	customRoleFound: false,
	hasValidLicense: true,
}));

vi.mock("@dokploy/server/db", () => {
	const rows = (row?: object) => ({
		innerJoin: () => rows(row),
		where: () => rows(row),
		// biome-ignore lint/suspicious/noThenProperty: Drizzle query chains are awaitable.
		then: (resolve: (value: unknown) => void) => resolve(row ? [row] : []),
	});
	const none = {
		findFirst: async () => undefined,
		findMany: async () => [],
	};
	const query: Record<string, unknown> = {
		member: {
			findFirst: async () => ({
				userId: "user-1",
				organizationId: "org-1",
				role: mocks.memberRole,
			}),
		},
		organizationRole: {
			findFirst: async () =>
				mocks.customRoleFound ? { id: "r-1" } : undefined,
		},
		projects: {
			findMany: async () => [],
		},
	};
	return {
		dbUrl: "postgres://mock:mock@localhost:5432/mock",
		db: {
			query: new Proxy(query, {
				get: (target, table: string) => target[table] ?? none,
			}),
			select: () => ({ from: () => rows({ organizationId: "org-1" }) }),
		},
	};
});

vi.mock("@dokploy/server/services/admin", async (importOriginal) => ({
	...(await importOriginal<object>()),
	isInstanceOwner: async (userId: string) => userId === mocks.ownerId,
}));

vi.mock("@dokploy/server/services/replacements/license-key", () => ({
	hasValidLicense: async () => mocks.hasValidLicense,
}));

const { assertCanGrantApiKeyAccess, isDbSnapshotAccess, restrictApiKey } =
	await import("@dokploy/server/services/api-key-access");
const { appRouter } = await import("@/server/api/root");
const { dbSnapshotRouter } = await import("@/server/api/routers/db-snapshot");
const { createTRPCRouter } = await import("@/server/api/trpc");

const makeRestrictedCaller = async (
	access:
		| { type: "readOnly"; resources: null }
		| { type: "custom"; resources: null; capabilities: Record<string, boolean> }
		| {
				type: "role";
				role: string;
				resources: {
					accessedProjects: string[];
					accessedEnvironments: string[];
					accessedServices: string[];
				};
		  },
) => {
	const key = await restrictApiKey(
		"key-1",
		access as never,
		{
			userId: "user-1",
			organizationId: "org-1",
			role: "owner",
		} as never,
	);
	if (!key) return null;
	return appRouter.createCaller({
		session: {
			userId: "user-1",
			activeOrganizationId: "org-1",
			restrictedApiKey: key,
		},
		user: { id: "user-1", role: key.member.role, email: "o@example.com" },
		req: { headers: { "x-api-key": "key" } },
		res: {},
	} as never);
};

const makeDbSnapshotKeyCaller = () =>
	makeRestrictedCaller({
		type: "role",
		role: API_KEY_DB_SNAPSHOT_ROLE,
		resources: {
			accessedProjects: [],
			accessedEnvironments: [],
			accessedServices: [],
		},
	});

const makeSessionCaller = (
	userId = "user-1",
	role: "owner" | "admin" | "member" | "observer" = "owner",
	oauthClientId?: string,
) =>
	appRouter.createCaller({
		session: {
			userId,
			activeOrganizationId: "org-1",
			...(oauthClientId && { oauthClientId }),
		},
		user: { id: userId, role, email: "u@example.com" },
		req: { headers: {} },
		res: {},
	} as never);

const sha256Hex = (data: Buffer | string) =>
	createHash("sha256").update(data).digest("hex");

const CONTAINER_ID = "a".repeat(64);
const VALID_DUMP = Buffer.concat([
	Buffer.from("PGDMP", "ascii"),
	Buffer.from("fake-postgres-custom-archive-payload"),
]);

interface FakeRunnerState {
	containerIds: string[];
	systemId: string;
	databaseName: string;
	dumpBytes: Buffer;
	dumpExitCode: number;
	listExitCode: number;
	terminateExitCode: number;
	restoreExitCode: number;
	restoreSql: string;
	psqlExitCode: number;
	psqlReceived: string[];
	commands: string[][];
	execCount: number;
	activeExecs: number;
	maxConcurrentExecs: number;
	dumpDelayMs: number;
	onPsqlKill?: () => void;
	onRestoreKill?: () => void;
}

const createFakeRunner = (
	overrides: Partial<FakeRunnerState> = {},
): { runner: DbSnapshotRunner; state: FakeRunnerState } => {
	const state: FakeRunnerState = {
		containerIds: [CONTAINER_ID],
		systemId: "7391827364519283746",
		databaseName: "dokploy",
		dumpBytes: VALID_DUMP,
		dumpExitCode: 0,
		listExitCode: 0,
		terminateExitCode: 0,
		restoreExitCode: 0,
		restoreSql: "CREATE TABLE example (id int);\n",
		psqlExitCode: 0,
		psqlReceived: [],
		commands: [],
		execCount: 0,
		activeExecs: 0,
		maxConcurrentExecs: 0,
		dumpDelayMs: 0,
		...overrides,
	};

	const makeSpawnHandle = (
		stdoutChunks: Buffer[],
		onEnd: (written: Buffer) => Promise<number>,
		onKill?: () => void,
	): DbSnapshotSpawnHandle => {
		const written: Buffer[] = [];
		let resolveDone: (code: number) => void = () => {};
		const done = new Promise<number>((resolve) => {
			resolveDone = resolve;
		});
		let finished = false;
		const finish = (code: number) => {
			if (finished) return;
			finished = true;
			resolveDone(code);
		};
		const stdin = new Writable({
			write(chunk, _encoding, callback) {
				written.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
				callback();
			},
			final(callback) {
				void onEnd(Buffer.concat(written)).then((code) => {
					finish(code);
					callback();
				});
			},
		});
		const stdout = Readable.from(stdoutChunks);
		return {
			stdin,
			stdout,
			done,
			kill: () => {
				onKill?.();
				finish(137);
			},
		};
	};

	const runner: DbSnapshotRunner = {
		async exec(args): Promise<DbSnapshotCommandResult> {
			state.commands.push(args);
			state.execCount += 1;
			state.activeExecs += 1;
			state.maxConcurrentExecs = Math.max(
				state.maxConcurrentExecs,
				state.activeExecs,
			);
			try {
				if (state.dumpDelayMs > 0) {
					await new Promise((r) => setTimeout(r, state.dumpDelayMs));
				}
				if (args[0] === "ps") {
					return {
						exitCode: 0,
						stdout: Buffer.from(`${state.containerIds.join("\n")}\n`),
					};
				}
				const sql = args[args.length - 1] ?? "";
				if (sql.includes("pg_control_system")) {
					return {
						exitCode: 0,
						stdout: Buffer.from(`${state.systemId}|${state.databaseName}\n`),
					};
				}
				if (sql.includes("pg_terminate_backend")) {
					return { exitCode: state.terminateExitCode, stdout: Buffer.alloc(0) };
				}
				return { exitCode: 1, stdout: Buffer.alloc(0) };
			} finally {
				state.activeExecs -= 1;
			}
		},
		spawn(args) {
			state.commands.push(args);
			if (args.includes("pg_dump")) {
				const chunks = state.dumpBytes.length > 0 ? [state.dumpBytes] : [];
				let resolveDone: (code: number) => void = () => {};
				const done = new Promise<number>((resolve) => {
					resolveDone = resolve;
				});
				const stdout = Readable.from(chunks);
				stdout.on("end", () => resolveDone(state.dumpExitCode));
				return {
					stdin: new Writable({
						write(_chunk, _encoding, callback) {
							callback();
						},
					}),
					stdout,
					done,
					kill: () => resolveDone(137),
				};
			}
			if (args.includes("--list")) {
				const h = makeSpawnHandle([], async () => state.listExitCode);
				// Auto-complete stdin since list reads from stdin
				return h;
			}
			if (args.includes("pg_restore")) {
				const chunks =
					state.restoreExitCode === 0 && state.restoreSql
						? [Buffer.from(state.restoreSql, "utf8")]
						: [];
				return makeSpawnHandle(
					chunks,
					async () => state.restoreExitCode,
					state.onRestoreKill,
				);
			}
			if (args.includes("psql")) {
				return makeSpawnHandle(
					[],
					async (written) => {
						state.psqlReceived.push(written.toString("utf8"));
						return state.psqlExitCode;
					},
					state.onPsqlKill,
				);
			}
			return makeSpawnHandle([], async () => 1);
		},
	};

	return { runner, state };
};

describe("DB-snapshot API keys access control", () => {
	beforeEach(() => {
		mocks.ownerId = "user-1";
		mocks.memberRole = "owner";
		mocks.customRoleFound = false;
		mocks.hasValidLicense = true;
	});

	it("are refused by every procedure except the four dbSnapshot.* endpoints", async () => {
		const caller = (await makeDbSnapshotKeyCaller()) as unknown as Record<
			string,
			Record<string, () => Promise<unknown>>
		>;
		expect(caller).not.toBeNull();
		const refused: string[] = [];
		const paths = Object.keys(appRouter._def.procedures);
		for (const path of paths) {
			const [router = "", procedure = ""] = path.split(".");
			const error = await caller[router]![procedure]!().catch(
				(cause: Error) => cause,
			);
			if (
				error instanceof Error &&
				error.message === "This action is not available to DB-snapshot API keys"
			) {
				refused.push(path);
			}
		}
		expect(paths.filter((path) => !refused.includes(path)).sort()).toEqual([
			"dbSnapshot.create",
			"dbSnapshot.delete",
			"dbSnapshot.list",
			"dbSnapshot.restore",
		]);
	});

	it("cannot be imitated by another role and cannot be granted via UI/API", async () => {
		expect(
			isDbSnapshotAccess({
				type: "role",
				role: API_KEY_DB_SNAPSHOT_ROLE,
				resources: {
					accessedProjects: [],
					accessedEnvironments: [],
					accessedServices: [],
				},
			}),
		).toBe(true);
		expect(
			await makeRestrictedCaller({
				type: "role",
				role: "apiKey:other",
				resources: {
					accessedProjects: [],
					accessedEnvironments: [],
					accessedServices: [],
				},
			}),
		).toBeNull();

		await expect(
			assertCanGrantApiKeyAccess(
				{
					userId: "user-1",
					organizationId: "org-1",
					role: "owner",
				} as never,
				{
					type: "role",
					role: API_KEY_DB_SNAPSHOT_ROLE,
					resources: {
						accessedProjects: [],
						accessedEnvironments: [],
						accessedServices: [],
					},
				},
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("refuses readOnly, updateOnly, custom keys, non-owners, and OAuth apps on all four dbSnapshot.* procedures", async () => {
		const id = "sw-snap-12345678";
		const hash = "a".repeat(64);
		const callAll = async (caller: ReturnType<typeof makeSessionCaller>) => {
			await expect(
				caller.dbSnapshot.create({ snapshotId: id }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(caller.dbSnapshot.list()).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			await expect(
				caller.dbSnapshot.restore({ snapshotId: id, expectedSha256: hash }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(
				caller.dbSnapshot.delete({ snapshotId: id }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		};

		const readOnly = await makeRestrictedCaller({
			type: "readOnly",
			resources: null,
		});
		const updateOnly = await makeRestrictedCaller({
			type: "role",
			role: "apiKey:updateOnly",
			resources: {
				accessedProjects: [],
				accessedEnvironments: [],
				accessedServices: [],
			},
		});
		const custom = await makeRestrictedCaller({
			type: "custom",
			resources: null,
			capabilities: {},
		});
		const nonOwner = makeSessionCaller("user-2", "admin");
		const oauthOwner = makeSessionCaller("user-1", "owner", "oauth-client-1");

		await callAll(readOnly!);
		await callAll(updateOnly!);
		await callAll(custom!);
		await callAll(nonOwner);
		await callAll(oauthOwner);
	});

	it("refuses an old dbSnapshot key when its user is no longer the instance owner", async () => {
		mocks.ownerId = "user-2";
		const caller = await makeDbSnapshotKeyCaller();
		expect(caller).not.toBeNull();
		const id = "sw-snap-12345678";
		const hash = "a".repeat(64);
		await expect(
			caller!.dbSnapshot.create({ snapshotId: id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(caller!.dbSnapshot.list()).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			caller!.dbSnapshot.restore({ snapshotId: id, expectedSha256: hash }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			caller!.dbSnapshot.delete({ snapshotId: id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("exposes the four /dbSnapshot.* paths with expected methods in OpenAPI", () => {
		const doc = generateOpenApiDocument(
			createTRPCRouter({ dbSnapshot: dbSnapshotRouter }),
			{
				title: "Dokploy",
				version: "test",
				baseUrl: "http://localhost:3000/api",
			},
		);
		expect(doc.paths?.["/dbSnapshot.create"]?.post).toBeDefined();
		expect(doc.paths?.["/dbSnapshot.list"]?.get).toBeDefined();
		expect(doc.paths?.["/dbSnapshot.restore"]?.post).toBeDefined();
		expect(doc.paths?.["/dbSnapshot.delete"]?.post).toBeDefined();
	});

	it("rejects unauthenticated calls to all four dbSnapshot.* procedures with UNAUTHORIZED", async () => {
		const unauthCaller = appRouter.createCaller({
			session: null,
			user: null,
			req: { headers: {} },
			res: {},
		} as never);
		const id = "sw-snap-12345678";
		const hash = "a".repeat(64);
		await expect(
			unauthCaller.dbSnapshot.create({ snapshotId: id }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		await expect(unauthCaller.dbSnapshot.list()).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		await expect(
			unauthCaller.dbSnapshot.restore({ snapshotId: id, expectedSha256: hash }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		await expect(
			unauthCaller.dbSnapshot.delete({ snapshotId: id }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});

	it("allows the instance owner session to list snapshots when directory does not exist", async () => {
		const prev = process.env.DOKPLOY_DB_SNAPSHOT_DIR;
		const dir = await mkdtemp(join(tmpdir(), "dokploy-snap-missing-"));
		await rm(dir, { recursive: true, force: true });
		process.env.DOKPLOY_DB_SNAPSHOT_DIR = dir;
		try {
			const caller = makeSessionCaller("user-1", "owner");
			expect(await caller.dbSnapshot.list()).toEqual({ snapshots: [] });
		} finally {
			if (prev === undefined) {
				delete process.env.DOKPLOY_DB_SNAPSHOT_DIR;
			} else {
				process.env.DOKPLOY_DB_SNAPSHOT_DIR = prev;
			}
		}
	});
});

describe("db-snapshot service", () => {
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "dokploy-db-snap-test-"));
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("creates a snapshot with 0700 dir, 0600 files, dokployVersion, no temp leftovers, and lists metadata only", async () => {
		const { runner } = createFakeRunner();
		const created = await createDatabaseSnapshot(
			{ snapshotId: "sw-snap-00000001" },
			{
				dir,
				runner,
				isCloud: false,
				isDemo: false,
				dokployVersion: "v0.32.1",
			},
		);

		expect(created).toMatchObject({
			snapshotId: "sw-snap-00000001",
			sha256: sha256Hex(VALID_DUMP),
			bytes: VALID_DUMP.length,
			postgresSystemId: "7391827364519283746",
			dokployVersion: "v0.32.1",
		});
		expect(Date.parse(created.createdAt)).not.toBeNaN();

		const dirMode = (await stat(dir)).mode & 0o777;
		expect(dirMode).toBe(0o700);
		expect((await stat(join(dir, "sw-snap-00000001.dump"))).mode & 0o777).toBe(
			0o600,
		);
		expect((await stat(join(dir, "sw-snap-00000001.json"))).mode & 0o777).toBe(
			0o600,
		);

		const entries = await readdir(dir);
		expect(entries.sort()).toEqual([
			"sw-snap-00000001.dump",
			"sw-snap-00000001.json",
		]);

		const listed = await listDatabaseSnapshots({ dir });
		expect(listed).toEqual({ snapshots: [created] });
		expect(JSON.stringify(listed)).not.toContain(dir);
	});

	it("refuses duplicate snapshotId with CONFLICT", async () => {
		const { runner } = createFakeRunner();
		await createDatabaseSnapshot(
			{ snapshotId: "sw-snap-duplicate" },
			{ dir, runner, isCloud: false, isDemo: false },
		);
		await expect(
			createDatabaseSnapshot(
				{ snapshotId: "sw-snap-duplicate" },
				{ dir, runner, isCloud: false, isDemo: false },
			),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("kills pg_dump when the dump stream fails mid-transfer and cleans up temp files", async () => {
		let dumpKilled = false;
		const { runner } = createFakeRunner();
		const failingRunner: DbSnapshotRunner = {
			exec: runner.exec,
			spawn(args) {
				if (args.includes("pg_dump")) {
					let resolveDone: (code: number) => void = () => {};
					const done = new Promise<number>((resolve) => {
						resolveDone = resolve;
					});
					const stdout = new Readable({
						read() {
							this.push(Buffer.from("PGDMP"));
							this.destroy(new Error("simulated ENOSPC / stream failure"));
						},
					});
					return {
						stdin: new Writable({
							write(_chunk, _encoding, callback) {
								callback();
							},
						}),
						stdout,
						done,
						kill: () => {
							dumpKilled = true;
							resolveDone(137);
						},
					};
				}
				return runner.spawn(args);
			},
		};

		await expect(
			createDatabaseSnapshot(
				{ snapshotId: "sw-snap-killdump" },
				{ dir, runner: failingRunner, isCloud: false, isDemo: false },
			),
		).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });

		expect(dumpKilled).toBe(true);
		expect(await readdir(dir)).toEqual([]);
	});

	it("cleans up temp files when PGDMP magic is invalid or pg_restore --list fails", async () => {
		const badMagic = createFakeRunner({
			dumpBytes: Buffer.from("NOT_A_PG_DUMP_ARCHIVE"),
		});
		await expect(
			createDatabaseSnapshot(
				{ snapshotId: "sw-snap-badmagic" },
				{ dir, runner: badMagic.runner, isCloud: false, isDemo: false },
			),
		).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
		expect(await readdir(dir)).toEqual([]);

		const badList = createFakeRunner({ listExitCode: 1 });
		await expect(
			createDatabaseSnapshot(
				{ snapshotId: "sw-snap-badlist1" },
				{ dir, runner: badList.runner, isCloud: false, isDemo: false },
			),
		).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
		expect(await readdir(dir)).toEqual([]);
	});

	it("refuses cloud and demo modes", async () => {
		const { runner } = createFakeRunner();
		await expect(
			createDatabaseSnapshot({}, { dir, runner, isCloud: true, isDemo: false }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			createDatabaseSnapshot({}, { dir, runner, isCloud: false, isDemo: true }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("restores inside a single BEGIN...COMMIT transaction and terminates other backends first", async () => {
		const { runner, state } = createFakeRunner();
		const created = await createDatabaseSnapshot(
			{ snapshotId: "sw-snap-restore1" },
			{ dir, runner, isCloud: false, isDemo: false },
		);

		const result = await restoreDatabaseSnapshot(
			{ snapshotId: created.snapshotId, expectedSha256: created.sha256 },
			{ dir, runner, isCloud: false, isDemo: false },
		);

		expect(result).toEqual({
			restored: true,
			snapshotId: created.snapshotId,
			sha256: created.sha256,
		});

		const terminateIdx = state.commands.findIndex((args) =>
			args.some((a) => a.includes("pg_terminate_backend")),
		);
		const psqlSpawnIdx = state.commands.findIndex(
			(args) =>
				args.includes("psql") &&
				!args.some((a) => a.includes("pg_control_system")) &&
				!args.some((a) => a.includes("pg_terminate_backend")),
		);
		expect(terminateIdx).toBeGreaterThan(-1);
		// Dokploy exits when it loses this connection, and the restore with it.
		expect(state.commands[terminateIdx]?.at(-1)).toContain(
			"l.objid = 2026082701",
		);
		expect(psqlSpawnIdx).toBeGreaterThan(terminateIdx);

		expect(state.psqlReceived).toHaveLength(1);
		const sql = state.psqlReceived[0]!;
		expect(
			sql.startsWith(
				"BEGIN;\nSET LOCAL lock_timeout = '30s';\nSET LOCAL statement_timeout = '540s';\n",
			),
		).toBe(true);
		expect(DOKPLOY_RESET_SQL).toContain("pg_namespace");
		expect(DOKPLOY_RESET_SQL).toContain("nspname NOT LIKE 'pg\\_%'");
		expect(DOKPLOY_RESET_SQL).toContain("nspname <> 'information_schema'");
		expect(DOKPLOY_RESET_SQL).toContain("DROP SCHEMA %I CASCADE");
		expect(DOKPLOY_RESET_SQL).toContain("CREATE SCHEMA public;");
		expect(sql).toContain(DOKPLOY_RESET_SQL);
		expect(sql).toContain("CREATE TABLE example (id int);");
		expect(sql.endsWith("\nCOMMIT;\n")).toBe(true);
	});

	it("restores pre-upgrade snapshots with missing or different dokployVersion", async () => {
		const { runner } = createFakeRunner();
		const created = await createDatabaseSnapshot(
			{ snapshotId: "sw-snap-preupgr1" },
			{
				dir,
				runner,
				isCloud: false,
				isDemo: false,
				dokployVersion: "v0.31.0",
			},
		);
		expect(
			await restoreDatabaseSnapshot(
				{ snapshotId: created.snapshotId, expectedSha256: created.sha256 },
				{
					dir,
					runner,
					isCloud: false,
					isDemo: false,
					dokployVersion: "v0.32.1",
				},
			),
		).toMatchObject({ restored: true, snapshotId: created.snapshotId });

		const jsonPath = join(dir, `${created.snapshotId}.json`);
		const parsed = JSON.parse(await readFile(jsonPath, "utf8")) as Record<
			string,
			unknown
		>;
		delete parsed.dokployVersion;
		await writeFile(jsonPath, JSON.stringify(parsed));

		expect(
			await restoreDatabaseSnapshot(
				{ snapshotId: created.snapshotId, expectedSha256: created.sha256 },
				{ dir, runner, isCloud: false, isDemo: false },
			),
		).toMatchObject({ restored: true, snapshotId: created.snapshotId });
	});

	it("refuses restore on checksum mismatch, tampered dump, or postgresSystemId mismatch", async () => {
		const { runner } = createFakeRunner();
		const created = await createDatabaseSnapshot(
			{ snapshotId: "sw-snap-verify01" },
			{ dir, runner, isCloud: false, isDemo: false },
		);

		await expect(
			restoreDatabaseSnapshot(
				{ snapshotId: created.snapshotId, expectedSha256: "0".repeat(64) },
				{ dir, runner, isCloud: false, isDemo: false },
			),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });

		const otherCluster = createFakeRunner({ systemId: "9999999999999999999" });
		await expect(
			restoreDatabaseSnapshot(
				{ snapshotId: created.snapshotId, expectedSha256: created.sha256 },
				{ dir, runner: otherCluster.runner, isCloud: false, isDemo: false },
			),
		).rejects.toMatchObject({ code: "CONFLICT" });

		const tampered = Buffer.from(VALID_DUMP);
		tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff;
		await writeFile(join(dir, `${created.snapshotId}.dump`), tampered);
		await expect(
			restoreDatabaseSnapshot(
				{ snapshotId: created.snapshotId, expectedSha256: created.sha256 },
				{ dir, runner, isCloud: false, isDemo: false },
			),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("sends ROLLBACK; when pg_restore exits non-zero during restore", async () => {
		const createFake = createFakeRunner();
		const created = await createDatabaseSnapshot(
			{ snapshotId: "sw-snap-rollback" },
			{ dir, runner: createFake.runner, isCloud: false, isDemo: false },
		);

		const failRestore = createFakeRunner({ restoreExitCode: 2 });
		await expect(
			restoreDatabaseSnapshot(
				{ snapshotId: created.snapshotId, expectedSha256: created.sha256 },
				{ dir, runner: failRestore.runner, isCloud: false, isDemo: false },
			),
		).rejects.toMatchObject({
			code: "INTERNAL_SERVER_ERROR",
			message: "Failed to read database snapshot during restore",
		});

		expect(failRestore.state.psqlReceived).toHaveLength(1);
		expect(failRestore.state.psqlReceived[0]).toContain("\nROLLBACK;\n");
		expect(failRestore.state.psqlReceived[0]).not.toContain("\nCOMMIT;\n");
	});

	it("prefers transaction failure error when both psql and pg_restore exit non-zero", async () => {
		const createFake = createFakeRunner();
		const created = await createDatabaseSnapshot(
			{ snapshotId: "sw-snap-psqlfail" },
			{ dir, runner: createFake.runner, isCloud: false, isDemo: false },
		);

		const bothFail = createFakeRunner({
			restoreExitCode: 137,
			psqlExitCode: 3,
		});
		await expect(
			restoreDatabaseSnapshot(
				{ snapshotId: created.snapshotId, expectedSha256: created.sha256 },
				{ dir, runner: bothFail.runner, isCloud: false, isDemo: false },
			),
		).rejects.toMatchObject({
			code: "INTERNAL_SERVER_ERROR",
			message: "Database snapshot restore transaction failed",
		});
	});

	it("fails cleanly and releases the lock when psql dies during a restore", async () => {
		const { runner } = createFakeRunner();
		const created = await createDatabaseSnapshot(
			{ snapshotId: "sw-snap-psqldies" },
			{ dir, runner, isCloud: false, isDemo: false },
		);
		const target = {
			snapshotId: created.snapshotId,
			expectedSha256: created.sha256,
		};

		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			// A real pipe either reports EPIPE or is closed without any error.
			for (const failure of [new Error("write EPIPE"), undefined]) {
				const dying: DbSnapshotRunner = {
					exec: runner.exec,
					spawn(args) {
						let exit: (code: number) => void = () => {};
						const done = new Promise<number>((resolve) => {
							exit = resolve;
						});
						if (args.includes("pg_restore")) {
							return {
								stdin: new Writable({
									write: (_chunk, _encoding, callback) => callback(),
								}),
								stdout: Readable.from([Buffer.from("CREATE TABLE a ();\n")]),
								done,
								kill: () => void setTimeout(exit, 20, 137),
							};
						}
						const stdin: Writable = new Writable({
							highWaterMark: 1,
							write(chunk, _encoding, callback) {
								if (String(chunk).startsWith("BEGIN;")) return callback();
								stdin.destroy(failure);
								exit(2);
							},
						});
						stdin.on("error", () => {});
						return { stdin, stdout: Readable.from([]), done, kill: () => {} };
					},
				};
				await expect(
					restoreDatabaseSnapshot(target, {
						dir,
						runner: dying,
						isCloud: false,
						isDemo: false,
					}),
				).rejects.toMatchObject({
					message: "Database snapshot restore transaction failed",
				});
			}
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
		expect(unhandled).toEqual([]);

		await expect(
			restoreDatabaseSnapshot(target, {
				dir,
				runner,
				isCloud: false,
				isDemo: false,
			}),
		).resolves.toMatchObject({ restored: true });
	});

	it("refuses symlinked artifacts and skips symlinked entries in list", async () => {
		const outside = await mkdtemp(join(tmpdir(), "dokploy-db-outside-"));
		try {
			const realDump = join(outside, "real.dump");
			const realJson = join(outside, "real.json");
			const id = "sw-snap-symlink1";
			const meta = {
				snapshotId: id,
				sha256: sha256Hex(VALID_DUMP),
				bytes: VALID_DUMP.length,
				createdAt: new Date().toISOString(),
				postgresSystemId: "7391827364519283746",
			};
			await writeFile(realDump, VALID_DUMP);
			await writeFile(realJson, JSON.stringify(meta));
			await symlink(realDump, join(dir, `${id}.dump`));
			await symlink(realJson, join(dir, `${id}.json`));

			expect(await listDatabaseSnapshots({ dir })).toEqual({ snapshots: [] });

			const { runner } = createFakeRunner();
			await expect(
				restoreDatabaseSnapshot(
					{ snapshotId: id, expectedSha256: meta.sha256 },
					{ dir, runner, isCloud: false, isDemo: false },
				),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });

			await expect(
				deleteDatabaseSnapshot({ snapshotId: id }, { dir }),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			// Original target files must remain untouched.
			expect(await readFile(realDump)).toEqual(VALID_DUMP);
		} finally {
			await rm(outside, { recursive: true, force: true });
		}
	});

	it("deletes snapshots idempotently", async () => {
		const { runner } = createFakeRunner();
		await createDatabaseSnapshot(
			{ snapshotId: "sw-snap-delete01" },
			{ dir, runner, isCloud: false, isDemo: false },
		);

		expect(
			await deleteDatabaseSnapshot({ snapshotId: "sw-snap-delete01" }, { dir }),
		).toEqual({ deleted: true, snapshotId: "sw-snap-delete01" });
		expect(
			await deleteDatabaseSnapshot({ snapshotId: "sw-snap-delete01" }, { dir }),
		).toEqual({ deleted: false, snapshotId: "sw-snap-delete01" });
	});

	it("serializes concurrent operations without overlap", async () => {
		const { runner, state } = createFakeRunner({ dumpDelayMs: 20 });
		const [first, second] = await Promise.all([
			createDatabaseSnapshot(
				{ snapshotId: "sw-snap-serial01" },
				{ dir, runner, isCloud: false, isDemo: false },
			),
			createDatabaseSnapshot(
				{ snapshotId: "sw-snap-serial02" },
				{ dir, runner, isCloud: false, isDemo: false },
			),
		]);

		expect(first.snapshotId).toBe("sw-snap-serial01");
		expect(second.snapshotId).toBe("sw-snap-serial02");
		expect(state.maxConcurrentExecs).toBe(1);
		expect((await listDatabaseSnapshots({ dir })).snapshots).toHaveLength(2);
	});
});
