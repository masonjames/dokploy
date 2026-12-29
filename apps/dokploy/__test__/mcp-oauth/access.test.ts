import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import handler from "@/server/routes/mcp";

const state = vi.hoisted(() => ({
	request: {} as Record<string, unknown>,
	config: null as { resourceUrl: string; issuer: string } | null,
}));

vi.mock("@dokploy/server", async (importOriginal) => ({
	...(await importOriginal<typeof import("@dokploy/server")>()),
	getMcpOAuthConfig: vi.fn(async () => state.config),
	validateApiRequest: vi.fn(async () => state.request),
}));

const keyWith = (type?: string) => ({
	user: { id: "user-1" },
	session: {
		activeOrganizationId: "org-1",
		apiKeyId: "key-1",
		...(type && { restrictedApiKey: { id: "key-1", access: { type } } }),
	},
});
const connectedApp = {
	user: { id: "user-1" },
	session: { activeOrganizationId: "org-1", oauthClientId: "client-1" },
};
const publicConfig = {
	resourceUrl: "https://dokploy.example.com/api/mcp",
	issuer: "https://dokploy.example.com/api/auth",
};

let server: Server;
let url: string;

beforeAll(async () => {
	server = createServer((req, res) => void handler(req, res));
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/mcp`;
});
afterAll(() => {
	server.close();
});
beforeEach(() => {
	state.config = null;
});

const listTools = async () => {
	const response = await fetch(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
	});
	const text = await response.text();
	const data = text.match(/^data: (.*)$/m)?.[1];
	return {
		response,
		tools: (data ? JSON.parse(data).result.tools : []) as {
			name: string;
			annotations: { readOnlyHint: boolean };
		}[],
	};
};

describe("who can use the MCP server", () => {
	it("lets a read-only key in without a domain, for reading only", async () => {
		state.request = keyWith("readOnly");
		const { response, tools } = await listTools();
		expect(response.status).toBe(200);
		expect(tools.map(({ name }) => name)).toContain("project-all");
		expect(tools.every((tool) => tool.annotations.readOnlyHint)).toBe(true);
	});

	it("offers a connected app every tool", async () => {
		state.config = publicConfig;
		state.request = connectedApp;
		const { tools } = await listTools();
		expect(tools.map(({ name }) => name)).toContain("application-deploy");
	});

	it.each([
		["a full-access key", keyWith()],
		["a custom key", keyWith("custom")],
		["a key with a role", keyWith("role")],
		["a browser session", { user: { id: "user-1" }, session: { id: "s" } }],
		["nobody", { user: null, session: null }],
	])("refuses %s", async (_case, request) => {
		state.request = request;
		expect((await listTools()).response.status).toBe(404);

		state.config = publicConfig;
		const { response } = await listTools();
		expect(response.status).toBe(401);
		expect(response.headers.get("www-authenticate")).toContain(
			"https://dokploy.example.com/.well-known/oauth-protected-resource/api/mcp",
		);
	});

	it("tells a rate-limited key when to come back", async () => {
		state.request = {
			user: null,
			session: null,
			rateLimited: { retryAfterSeconds: 30 },
		};
		const { response } = await listTools();
		expect(response.status).toBe(429);
		expect(response.headers.get("retry-after")).toBe("30");
	});
});
