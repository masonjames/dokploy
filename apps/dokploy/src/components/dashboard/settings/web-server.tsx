import { Link } from "@tanstack/react-router";
import copy from "copy-to-clipboard";
import { CopyIcon, ServerIcon } from "lucide-react";
import { toast } from "sonner";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "~/components/ui/card";
import { api } from "~/utils/api";
import { ToggleDockerCleanup } from "./servers/actions/toggle-docker-cleanup";

export const WebServer = () => {
	const { data: webServerSettings } =
		api.settings.getWebServerSettings.useQuery();

	const { data: dokployVersion } = api.settings.getDokployVersion.useQuery();

	return (
		<div className="w-full">
			<Card className="h-full bg-sidebar  p-1.5 sm:p-2.5 rounded-xl  max-w-5xl mx-auto">
				<div className="rounded-xl bg-background shadow-md ">
					<CardHeader>
						<CardTitle className="text-xl flex flex-row gap-2">
							<ServerIcon className="size-6 text-muted-foreground self-center" />
							Maintenance
						</CardTitle>
						<CardDescription>Version, IP and cleanup.</CardDescription>
					</CardHeader>
					<CardContent className="px-3 sm:px-6 space-y-4 py-6 border-t">
						<div className="grid overflow-hidden rounded-lg border sm:grid-cols-3">
							<div className="flex flex-col gap-1.5 border-b p-4 sm:border-r sm:border-b-0">
								<span className="app-label">Version</span>
								<span className="text-sm text-foreground">
									{dokployVersion ?? "—"}
								</span>
							</div>
							<div className="flex flex-col gap-1.5 border-b p-4 sm:border-r sm:border-b-0">
								<span className="app-label">Server IP</span>
								<span className="flex items-center gap-1.5 text-sm text-foreground">
									{webServerSettings?.serverIp ?? "—"}
									{webServerSettings?.serverIp && (
										<button
											type="button"
											aria-label="Copy server IP"
											className="text-muted-foreground transition-colors hover:text-foreground"
											onClick={() => {
												copy(webServerSettings.serverIp ?? "");
												toast.success("Copied to clipboard");
											}}
										>
											<CopyIcon className="size-3.5" />
										</button>
									)}
								</span>
							</div>
							<div className="flex flex-col gap-1.5 p-4">
								<span className="app-label">Docker cleanup</span>
								<ToggleDockerCleanup label="Daily" />
							</div>
						</div>
						<p className="text-sm text-muted-foreground">
							This server runs the{" "}
							<a
								href="https://github.com/masonjames/dokploy-caddy"
								target="_blank"
								rel="noopener"
								className="text-foreground underline underline-offset-3"
							>
								Dokploy + Caddy fork
							</a>
							. It is updated through the fork's releases, not from this panel,
							because an update from here would install upstream Dokploy.
							Traefik and Caddy are set up per server under{" "}
							<Link
								to="/infrastructure"
								className="text-foreground underline underline-offset-3"
							>
								Infrastructure
							</Link>
							.
						</p>
					</CardContent>
				</div>
			</Card>
		</div>
	);
};
