import { API_KEY_UPDATE_ONLY_ROLE } from "@dokploy/server/lib/access-control";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	application: undefined as Record<string, unknown> | undefined,
	compose: undefined as Record<string, unknown> | undefined,
	deployment: undefined as Record<string, unknown> | undefined,
	set: vi.fn(),
	add: vi.fn(),
	jobs: [] as { data: Record<string, unknown>; state: string }[],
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
		applications: { findFirst: async () => mocks.application },
		compose: { findFirst: async () => mocks.compose },
		deployments: { findFirst: async () => mocks.deployment },
		member: {
			findFirst: async () => ({
				userId: "user-1",
				organizationId: "org-1",
				role: "owner",
			}),
		},
		projects: {
			findMany: async () => [
				{
					projectId: "project-1",
					environments: [
						{
							environmentId: "env-1",
							applications: [
								{ applicationId: "app-1" },
								{ applicationId: "app-2" },
							],
						},
					],
				},
			],
		},
	};
	return {
		dbUrl: "postgres://mock:mock@localhost:5432/mock",
		db: {
			query: new Proxy(query, {
				get: (target, table: string) => target[table] ?? none,
			}),
			select: () => ({ from: () => rows({ organizationId: "org-1" }) }),
			update: () => ({
				set: (values: unknown) => {
					mocks.set(values);
					return { where: () => ({ returning: async () => [{ id: "x" }] }) };
				},
			}),
		},
	};
});

vi.mock("@/server/queues/queueSetup", async (importOriginal) => {
	const forService = (field: string) => async (id: string) =>
		mocks.jobs.filter(({ data }) => data[field] === id);
	return {
		...(await importOriginal<object>()),
		getJobsByApplicationId: forService("applicationId"),
		getJobsByComposeId: forService("composeId"),
		myQueue: {
			add: mocks.add,
			getJob: async (id: string) => {
				const job = mocks.jobs.find(({ data }) => data.deploymentId === id);
				return job && { data: job.data, getState: async () => job.state };
			},
		},
	};
});

const { restrictApiKey } = await import(
	"@dokploy/server/services/api-key-access"
);
const { appRouter } = await import("@/server/api/root");

const digest = (character: string) => `@sha256:${character.repeat(64)}`;
const oldImage = `ghcr.io/example/app:1${digest("a")}`;
const newImage = `ghcr.io/example/app:2${digest("b")}`;

const keyCaller = async (role = API_KEY_UPDATE_ONLY_ROLE) => {
	const key = await restrictApiKey(
		"key-1",
		{
			type: "role",
			role,
			resources: {
				accessedProjects: [],
				accessedEnvironments: [],
				accessedServices: ["app-1"],
			},
		},
		{ userId: "user-1", organizationId: "org-1", role: "owner" } as never,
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

const update = async (input: object = {}) =>
	(await keyCaller())!.serviceImage.update({
		serviceId: "app-1",
		expectedImage: oldImage,
		newImage,
		...input,
	});

const status = async (input: object = {}) =>
	(await keyCaller())!.serviceImage.status({ serviceId: "app-1", ...input });

const composeRow = (composeFile: string, sourceType = "raw") => ({
	name: "stack",
	serverId: null,
	sourceType,
	composeFile,
});

beforeEach(() => {
	mocks.application = {
		name: "app",
		serverId: "server-1",
		sourceType: "docker",
		dockerImage: oldImage,
	};
	mocks.compose = undefined;
	mocks.deployment = undefined;
	mocks.jobs = [];
	mocks.set.mockReset();
	mocks.add.mockReset();
});

describe("update-only API keys", () => {
	it("are refused by every procedure except two", async () => {
		const caller = (await keyCaller()) as unknown as Record<
			string,
			Record<string, () => Promise<unknown>>
		>;
		const refused: string[] = [];
		const paths = Object.keys(appRouter._def.procedures);
		for (const path of paths) {
			const [router = "", procedure = ""] = path.split(".");
			const error = await caller[router]![procedure]!().catch(
				(cause: Error) => cause,
			);
			if (
				error instanceof Error &&
				error.message === "This action is not available to update-only API keys"
			) {
				refused.push(path);
			}
		}
		expect(paths.filter((path) => !refused.includes(path))).toEqual([
			"serviceImage.update",
			"serviceImage.status",
		]);
	});

	it("can't be imitated by another role", async () => {
		expect(await keyCaller("apiKey:other")).toBeNull();
	});

	it("only reach the services they were made for", async () => {
		await expect(update({ serviceId: "app-2" })).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		await expect(status({ serviceId: "app-2" })).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		expect(mocks.set).not.toHaveBeenCalled();
	});
});

describe("serviceImage.update", () => {
	it("changes only the image, then queues the returned deployment", async () => {
		const { deploymentId } = await update();
		expect(mocks.set.mock.calls).toEqual([[{ dockerImage: newImage }]]);
		expect(mocks.add).toHaveBeenCalledExactlyOnceWith(
			"deployments",
			expect.objectContaining({
				deploymentId,
				applicationId: "app-1",
				applicationType: "application",
				type: "deploy",
				serverId: "server-1",
			}),
			{ jobId: deploymentId },
		);
	});

	it.each([
		["ghcr.io/example/app:2", /digest/],
		[`ghcr.io/example/app@sha256:${"b".repeat(63)}`, /digest/],
		[`ghcr.io/example/other${digest("b")}`, /repository/],
		[`docker.io/example/app${digest("b")}`, /repository/],
		[`ghcr.io.example.com/example/app${digest("b")}`, /repository/],
		[`ghcr.io/example/app${digest("b")}\n    privileged: true`, /digest/],
		[oldImage, /already/],
	])("refuses %s", async (image, message) => {
		await expect(update({ newImage: image })).rejects.toThrow(message);
		expect(mocks.set).not.toHaveBeenCalled();
		expect(mocks.add).not.toHaveBeenCalled();
	});

	it("treats Docker Hub's short and full names as one repository", async () => {
		mocks.application!.dockerImage = "postgres:16";
		await update({
			expectedImage: "postgres:16",
			newImage: `docker.io/library/postgres${digest("b")}`,
		});
		expect(mocks.add).toHaveBeenCalledOnce();
	});

	it("refuses another current image than the expected one", async () => {
		await expect(update({ expectedImage: newImage })).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});

	it("refuses a source build", async () => {
		mocks.application!.sourceType = "github";
		await expect(update()).rejects.toThrow(/from source/);
	});

	it.each(["waiting", "active"])("refuses while a job is %s", async (state) => {
		mocks.jobs = [{ data: { applicationId: "app-1" }, state }];
		await expect(update()).rejects.toMatchObject({ code: "CONFLICT" });
		expect(mocks.set).not.toHaveBeenCalled();
	});

	it("refuses while a deployment is recorded as running", async () => {
		mocks.deployment = { deploymentId: "other" };
		await expect(update()).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("lets one of two simultaneous updates through", async () => {
		const results = await Promise.allSettled([update(), update()]);
		expect(results.map(({ status }) => status).sort()).toEqual([
			"fulfilled",
			"rejected",
		]);
		expect(mocks.add).toHaveBeenCalledOnce();
	});

	it("refuses fields that are not part of the change", async () => {
		await expect(update({ env: "A=1" })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
	});
});

describe("serviceImage.update in a Compose file", () => {
	const file = (web: string, rest = "") =>
		`# keep me\nservices:\n  web:\n    image: ${web} # pinned\n    environment: { A: "1" }\n${rest}`;
	const updateWeb = () => update({ composeService: "web" });

	beforeEach(() => {
		mocks.application = undefined;
	});

	it.each([oldImage, `"${oldImage}"`, `'${oldImage}'`])(
		"replaces %s and leaves the rest of the text alone",
		async (written) => {
			const sidecar = `  sidecar:\n    image: ${oldImage}\n`;
			mocks.compose = composeRow(file(written, sidecar));
			await updateWeb();
			expect(mocks.set.mock.calls).toEqual([
				[{ composeFile: file(newImage, sidecar) }],
			]);
			expect(mocks.add.mock.calls[0]?.[1]).toMatchObject({
				applicationType: "compose",
				composeId: "app-1",
			});
		},
	);

	it.each([
		[
			"an anchored service",
			`services:\n  web: &web\n    image: ${oldImage}\n  worker:\n    <<: *web\n`,
			/reuse/,
		],
		[
			"an anchored image",
			`services:\n  web:\n    image: &image ${oldImage}\n  worker:\n    image: *image\n`,
			/reuse/,
		],
		[
			"an extended service",
			`services:\n  web:\n    image: ${oldImage}\n  worker:\n    extends:\n      service: web\n`,
			/reuse/,
		],
		[
			"a merged image",
			`x-base: &base\n  image: ${oldImage}\nservices:\n  web:\n    <<: *base\n`,
			/own image/,
		],
		[
			"a built service",
			`services:\n  web:\n    build: .\n    image: ${oldImage}\n`,
			/built/,
		],
		["a missing service", "services:\n  api:\n    image: x\n", /no service/],
	])("refuses %s", async (_, composeFile, message) => {
		mocks.compose = composeRow(composeFile);
		await expect(updateWeb()).rejects.toThrow(message);
		expect(mocks.set).not.toHaveBeenCalled();
	});

	it("refuses an image that a variable names", async () => {
		const image = "ghcr.io/example/app:${TAG}";
		mocks.compose = composeRow(file(image));
		await expect(
			update({ composeService: "web", expectedImage: image }),
		).rejects.toThrow(/plain image reference/);
	});

	it("refuses a file from Git and a call without the service's name", async () => {
		mocks.compose = composeRow(file(oldImage), "github");
		await expect(updateWeb()).rejects.toThrow(/from Git/);
		await expect(update()).rejects.toThrow(/Name the service/);
	});
});

describe("serviceImage.status", () => {
	const job = (state: string, applicationId = "app-1") => ({
		data: {
			applicationType: "application",
			applicationId,
			deploymentId: "d-1",
		},
		state,
	});

	it("returns the image alone without a deployment ID", async () => {
		expect(await status()).toEqual({ image: oldImage, deployment: null });
	});

	it("returns the recorded state", async () => {
		mocks.deployment = { status: "done", startedAt: "1", finishedAt: "2" };
		expect((await status({ deploymentId: "d-1" })).deployment).toEqual({
			deploymentId: "d-1",
			status: "done",
			startedAt: "1",
			finishedAt: "2",
		});
	});

	it.each([
		["waiting", [job("waiting")]],
		["error", [job("failed")]],
		["missing", []],
		["missing", [job("waiting", "app-2")]],
	])("reports %s without a record", async (expected, jobs) => {
		mocks.jobs = jobs;
		const { deployment } = await status({ deploymentId: "d-1" });
		expect(deployment?.status).toBe(expected);
	});
});
