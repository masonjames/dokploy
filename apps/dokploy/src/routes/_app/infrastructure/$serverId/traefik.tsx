import { createFileRoute, redirect } from "@tanstack/react-router";

// The page's address in upstream Dokploy, kept for bookmarks.
export const Route = createFileRoute("/_app/infrastructure/$serverId/traefik")({
	beforeLoad: ({ params }) => {
		throw redirect({
			to: "/infrastructure/$serverId/proxy",
			params,
			replace: true,
		});
	},
});
