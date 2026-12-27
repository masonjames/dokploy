import { CADDY_IMAGE } from "@dokploy/server";
import { paths } from "@dokploy/server/constants";
import { db } from "@dokploy/server/db";
import { beforeEach, expect, test, vi } from "vitest";

const getWebServerProvider = vi.hoisted(() => vi.fn());
const removeCaddyFile = vi.hoisted(() => vi.fn());
const caddyContainer = vi.hoisted(() => vi.fn());
const updateCaddy = vi.hoisted(() => vi.fn());

vi.mock("@dokploy/server", async (original) => ({
	...(await original<typeof import("@dokploy/server")>()),
	IS_CLOUD: false,
	getWebServerProvider,
	removeCaddyFile,
	caddyContainer,
	updateCaddy,
}));
vi.mock("@/server/api/utils/audit", () => ({ audit: vi.fn() }));

import { settingsRouter } from "@/server/api/routers/settings";

const FILE = `${paths().MAIN_CADDY_PATH}/sites/custom.caddy`;

const as = (role: string) => {
	vi.mocked(db.query.member.findFirst).mockResolvedValue({
		userId: "user-1",
		organizationId: "org-1",
		role,
	} as never);
	return settingsRouter.createCaller({
		session: { userId: "user-1", activeOrganizationId: "org-1" },
		user: { id: "user-1", role, ownerId: "user-1", email: "user@example.com" },
		req: { headers: {} },
		res: {},
	} as never);
};

beforeEach(() => {
	vi.clearAllMocks();
	getWebServerProvider.mockResolvedValue("caddy");
});

test("a member cannot delete a Caddy file or see the container", async () => {
	await expect(
		as("member").removeCaddyFile({ path: FILE }),
	).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	await expect(as("member").getCaddyStatus({})).rejects.toMatchObject({
		code: "UNAUTHORIZED",
	});
	await expect(as("member").updateCaddy({})).rejects.toMatchObject({
		code: "UNAUTHORIZED",
	});

	expect(removeCaddyFile).not.toHaveBeenCalled();
	expect(caddyContainer).not.toHaveBeenCalled();
	expect(updateCaddy).not.toHaveBeenCalled();
});

test("an admin deletes a Caddy file and sees the container", async () => {
	caddyContainer.mockResolvedValue({ image: "caddy:2", status: "running" });

	expect(await as("admin").removeCaddyFile({ path: FILE })).toBe(true);
	expect(await as("admin").getCaddyStatus({})).toEqual({
		image: "caddy:2",
		status: "running",
		expected: CADDY_IMAGE,
	});

	expect(removeCaddyFile).toHaveBeenCalledWith(FILE, undefined);

	expect(await as("admin").updateCaddy({})).toBe(true);
	expect(updateCaddy).toHaveBeenCalledWith(undefined);
});
