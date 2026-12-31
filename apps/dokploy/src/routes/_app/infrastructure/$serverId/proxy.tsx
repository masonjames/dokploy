import { createFileRoute } from "@tanstack/react-router";
import { ShowTraefikSystem } from "~/components/dashboard/file-system/show-traefik-system";
import {
	guardSection,
	toServerId,
} from "~/components/dashboard/infrastructure/sections";
import { ServerConnectionGate } from "~/components/dashboard/infrastructure/server-connection-gate";
import { WebServerOverview } from "~/components/dashboard/infrastructure/web-server-overview";
import { ListLoader } from "~/components/shared/list-states";

export const Route = createFileRoute("/_app/infrastructure/$serverId/proxy")({
	beforeLoad: ({ context, params }) =>
		guardSection(context.trpc, params.serverId, "proxy"),
	pendingComponent: ListLoader,
	component: Page,
});

function Page() {
	const serverId = toServerId(Route.useParams().serverId);
	return (
		<ServerConnectionGate serverId={serverId}>
			<WebServerOverview serverId={serverId} />
			<ShowTraefikSystem serverId={serverId} />
		</ServerConnectionGate>
	);
}
