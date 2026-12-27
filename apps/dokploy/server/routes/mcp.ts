import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
	getMcpOAuthConfig,
	getMcpResourceMetadataUrl,
	OPENAPI_MAX_JSON_BODY_SIZE,
	validateApiRequest,
} from "@dokploy/server";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { createTRPCContext } from "@/server/api/trpc";
import packageInfo from "../../package.json";
import { readBody, sendJson } from "../http";
import { callTool, readToolDefinitions, toolDefinitions } from "../mcp/tools";

export default async function handler(
	req: IncomingMessage,
	res: ServerResponse,
) {
	const result = await validateApiRequest(req, { allowOAuth: true });
	if ("rateLimited" in result && result.rateLimited) {
		const { retryAfterSeconds } = result.rateLimited;
		if (retryAfterSeconds) res.setHeader("Retry-After", retryAfterSeconds);
		return sendJson(res, 429, { error: "Rate limit exceeded" });
	}

	// Cookies and other API keys are ignored. A read-only key needs neither the
	// setting nor a domain: it can already read the same data through the API.
	const { session } = result;
	const isReadOnlyKey =
		!!session &&
		"restrictedApiKey" in session &&
		session.restrictedApiKey?.access.type === "readOnly";
	const isConnectedApp = !!session && "oauthClientId" in session;

	if (!isReadOnlyKey && !isConnectedApp) {
		const config = await getMcpOAuthConfig();
		if (!config) return sendJson(res, 404, { error: "Not Found" });
		const error = req.headers.authorization ? ', error="invalid_token"' : "";
		res.setHeader(
			"WWW-Authenticate",
			`Bearer resource_metadata="${getMcpResourceMetadataUrl(config)}"${error}`,
		);
		return sendJson(res, 401, { error: "Unauthorized" });
	}

	const parsed = await readBody(req, res, OPENAPI_MAX_JSON_BODY_SIZE);
	if (!parsed) return;

	const ctx = await createTRPCContext({ req, res } as never);
	const mcp = createMcpHandler(
		() => {
			const mcpServer = new McpServer({
				name: "dokploy",
				version: packageInfo.version,
			});
			// The tools carry their own JSON schemas and checks, so they skip
			// registerTool and are served by the low-level handlers.
			const { server } = mcpServer;
			server.registerCapabilities({ tools: {} });
			server.setRequestHandler("tools/list", () => ({
				tools: isReadOnlyKey ? readToolDefinitions : toolDefinitions,
			}));
			server.setRequestHandler("tools/call", ({ params }) =>
				callTool(ctx, params.name, params.arguments),
			);
			return mcpServer;
		},
		// The tools never change, so there is nothing to subscribe to.
		{ maxSubscriptions: 0 },
	);

	try {
		const headers = new Headers();
		for (const [name, value] of Object.entries(req.headers)) {
			if (typeof value === "string") headers.set(name, value);
		}
		const hasBody = req.method !== "GET" && req.method !== "HEAD";
		const response = await mcp.fetch(
			new Request("http://localhost/api/mcp", {
				method: req.method,
				headers,
				body: hasBody ? JSON.stringify(parsed.body ?? null) : undefined,
			}),
			{ parsedBody: parsed.body },
		);
		res.writeHead(response.status, Object.fromEntries(response.headers));
		if (response.body) {
			await pipeline(Readable.fromWeb(response.body as never), res);
		} else {
			res.end();
		}
	} finally {
		await mcp.close();
	}
}
