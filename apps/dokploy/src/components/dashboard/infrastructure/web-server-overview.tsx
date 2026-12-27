import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { SwitchWebServer } from "~/components/dashboard/settings/web-server/switch-web-server";
import { AlertBlock } from "~/components/shared/alert-block";
import { DialogAction } from "~/components/shared/dialog-action";
import { StatusPill } from "~/components/shared/list-states";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { api, type RouterOutputs } from "~/utils/api";

type Provider = RouterOutputs["settings"]["getWebServerProvider"]["provider"];

export const WEB_SERVER_NAMES: Record<Provider, string> = {
	traefik: "Traefik",
	caddy: "Caddy",
};

// Only admins are told which proxy a server runs, and Dokploy Cloud has one.
export const useWebServerProvider = (serverId?: string, enabled = true) => {
	const { data: isCloud } = api.settings.isCloud.useQuery();
	const { data: user } = api.user.get.useQuery();
	const isAdmin = user?.role === "owner" || user?.role === "admin";
	return api.settings.getWebServerProvider.useQuery(
		{ serverId },
		{
			enabled: enabled && isCloud === false && isAdmin,
			// A switch or an update ends in the background.
			refetchInterval: ({ state }) =>
				state.data?.lastSwitch?.status === "running" ? 2000 : false,
		},
	).data;
};

const OPTION = "flex h-7 items-center rounded-md px-3 text-xs";

const Cell = ({
	label,
	children,
}: {
	label: string;
	children: React.ReactNode;
}) => (
	<div className="flex min-w-0 flex-col items-start gap-1.5 border-b border-border p-4 last:border-b-0 sm:border-r sm:border-b-0 sm:last:border-r-0">
		<span className="app-label">{label}</span>
		{children}
	</div>
);

interface Props {
	serverId?: string;
}

export const WebServerOverview = ({ serverId }: Props) => {
	const webServer = useWebServerProvider(serverId);
	const isCaddy = webServer?.provider === "caddy";
	const {
		data: container,
		isPending,
		isError,
	} = api.settings.getCaddyStatus.useQuery({ serverId }, { enabled: isCaddy });

	const utils = api.useUtils();
	const wasUpdating = useRef(false);
	const update = api.settings.updateCaddy.useMutation({
		// Shown as running at once, so that the outcome is polled for even while
		// the proxy this page is served through is being replaced.
		onMutate: async () => {
			await utils.settings.getWebServerProvider.cancel({ serverId });
			wasUpdating.current = true;
			utils.settings.getWebServerProvider.setData(
				{ serverId },
				(current) =>
					current && {
						...current,
						lastSwitch: {
							target: "caddy",
							update: true,
							status: "running",
							message: "",
						},
					},
			);
		},
		// An answer lost while the proxy is replaced is not a refusal, and the
		// poll finds the outcome.
		onError: (error) => {
			if (!error.data) return;
			wasUpdating.current = false;
			toast.error(error.message);
			utils.settings.getWebServerProvider.invalidate({ serverId });
		},
	});
	const lastUpdate = webServer?.lastSwitch?.update
		? webServer.lastSwitch
		: undefined;
	const updating = update.isPending || lastUpdate?.status === "running";
	useEffect(() => {
		if (lastUpdate?.status === "running") {
			wasUpdating.current = true;
			return;
		}
		if (!wasUpdating.current) return;
		wasUpdating.current = false;
		utils.settings.getCaddyStatus.invalidate({ serverId });
		if (lastUpdate?.status === "done") toast.success(lastUpdate.message);
	}, [lastUpdate, serverId, utils]);

	if (!webServer) return null;
	const { lastSwitch, syncError } = webServer;
	// A switch records its target before it is done. The control keeps showing
	// where the switch started, so that its dialog stays open to report a
	// failure.
	const provider: Provider =
		lastSwitch?.status === "running" && !lastSwitch.update
			? lastSwitch.target === "caddy"
				? "traefik"
				: "caddy"
			: webServer.provider;

	return (
		<>
			<div
				className={cn(
					"grid overflow-hidden rounded-lg border border-border",
					isCaddy && "sm:grid-cols-3",
				)}
			>
				<Cell label="Web server">
					<div className="flex rounded-lg bg-muted p-0.5">
						{(Object.keys(WEB_SERVER_NAMES) as Provider[]).map((option) =>
							option === provider ? (
								<span
									key={option}
									aria-current="true"
									className={cn(OPTION, "bg-background text-foreground")}
								>
									{WEB_SERVER_NAMES[option]}
								</span>
							) : (
								<SwitchWebServer
									key={option}
									serverId={serverId}
									provider={provider}
								>
									<button
										type="button"
										className={cn(
											OPTION,
											"cursor-pointer text-muted-foreground transition-colors hover:text-foreground",
										)}
									>
										{WEB_SERVER_NAMES[option]}
									</button>
								</SwitchWebServer>
							),
						)}
					</div>
				</Cell>
				{isCaddy && (
					<>
						<Cell label="Container">
							{container ? (
								<span className="flex flex-wrap items-center gap-2 text-sm">
									<span className="font-mono">{container.image}</span>
									<StatusPill
										tone={container.status === "running" ? "success" : "error"}
									>
										{container.status}
									</StatusPill>
									{(container.unfinished ||
										container.image !== container.expected) && (
										<DialogAction
											title={
												container.image === container.expected
													? "Finish the Caddy update?"
													: `Update Caddy to ${container.expected}?`
											}
											description={
												container.image === container.expected
													? "An earlier update stopped before it was done and left a second container. This removes it and makes sure Caddy is serving."
													: `${container.expected} checks this server's configuration first. Then it replaces ${container.image}, and sites on this server are unreachable for a few seconds. If the new Caddy does not start, the current one comes back.`
											}
											onClick={() => update.mutate({ serverId })}
										>
											<Button variant="outline" size="xs" isLoading={updating}>
												{container.image === container.expected
													? "Finish the update"
													: `Update to ${container.expected}`}
											</Button>
										</DialogAction>
									)}
								</span>
							) : (
								<span className="text-sm text-muted-foreground">
									{isPending ? "—" : isError ? "Unavailable" : "Not found"}
								</span>
							)}
						</Cell>
						<Cell label="Configuration">
							{syncError ? (
								<StatusPill tone="error">Not loaded</StatusPill>
							) : container?.status === "running" ? (
								<StatusPill tone="success">Live</StatusPill>
							) : (
								<span className="text-sm text-muted-foreground">
									{isPending ? "—" : "Not serving"}
								</span>
							)}
						</Cell>
					</>
				)}
			</div>
			{lastUpdate?.status === "failed" && (
				<AlertBlock type="error">
					The update did not complete.
					<pre className="pt-1 font-mono text-xs whitespace-pre-wrap">
						{lastUpdate.message}
					</pre>
				</AlertBlock>
			)}
			{syncError && (
				<AlertBlock type="error">
					Caddy has not loaded the latest configuration. Changes saved since
					then are not live.
					<span className="block pt-1 font-mono text-xs break-words">
						{syncError}
					</span>
				</AlertBlock>
			)}
		</>
	);
};
