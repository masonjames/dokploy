import { FileText, Folder, FolderOpen } from "lucide-react";
import React from "react";
import { AlertBlock } from "~/components/shared/alert-block";
import { EmptyState } from "~/components/shared/list-states";
import { Tree } from "~/components/ui/file-tree";
import { Skeleton } from "~/components/ui/skeleton";
import { api } from "~/utils/api";
import { NewCaddyFile } from "./new-caddy-file";
import { ShowCaddyFile } from "./show-caddy-file";
import { ShowTraefikFile } from "./show-traefik-file";

interface Props {
	serverId?: string;
}
export const ShowTraefikSystem = ({ serverId }: Props) => {
	const [file, setFile] = React.useState<null | string>(null);
	// The tree keeps its own selection, so it is remounted when the open file
	// changes from outside it.
	const [treeKey, setTreeKey] = React.useState(0);
	const openFile = (path: string | null) => {
		setFile(path);
		setTreeKey((key) => key + 1);
	};
	// A save or delete can finish after another file was opened, and must not
	// take that one away.
	const replaceFile = (from: string, to: string | null) => {
		if (file === from) openFile(to);
	};

	const {
		data: directories,
		isLoading,
		error,
		isError,
	} = api.settings.readDirectories.useQuery(
		{
			serverId,
		},
		{
			retry: 2,
		},
	);

	const { data: permissions } = api.user.getPermissions.useQuery();

	// A Caddy server lists Caddy's own folder, which starts with the Caddyfile.
	const caddyfile = directories?.[0];
	const isCaddy = caddyfile?.name === "Caddyfile";
	const files =
		directories?.flatMap((entry) =>
			"children" in entry
				? (entry.children?.map((child) => child.id) ?? [])
				: [entry.id],
		) ?? [];

	// After a switch the other proxy's files are listed, and the open one is
	// not among them.
	React.useEffect(() => {
		setFile(null);
		setTreeKey((key) => key + 1);
	}, [isCaddy]);

	return (
		<div className="flex w-full flex-col gap-3">
			{isCaddy ? (
				<div className="flex flex-wrap items-center justify-between gap-2">
					<p className="text-xs text-muted-foreground">
						<code className="text-foreground">/etc/dokploy/caddy</code> · Your
						own configuration goes in global/ and sites/. If Caddy rejects a
						change, the file is left as it was.
					</p>
					{permissions?.traefikFiles.write && (
						<NewCaddyFile
							root={caddyfile.id.slice(0, -"/Caddyfile".length)}
							taken={files}
							onCreate={openFile}
						/>
					)}
				</div>
			) : (
				<p className="text-xs text-muted-foreground">
					<code className="text-foreground">/etc/dokploy/traefik</code> ·
					Invalid config can take Traefik down and make your apps unreachable.
				</p>
			)}
			{isError && <AlertBlock type="error">{error?.message}</AlertBlock>}
			{isLoading ? (
				<div
					aria-busy="true"
					className="flex min-h-[640px] flex-col overflow-hidden rounded-lg border border-border lg:flex-row"
				>
					<div className="flex w-full shrink-0 flex-col gap-3 border-b border-border p-4 lg:w-64 lg:border-r lg:border-b-0">
						{[28, 20, 24].map((w) => (
							<div key={w} className="flex items-center gap-2.5">
								<Skeleton className="size-4" />
								<Skeleton className="h-3.5" style={{ width: `${w * 4}px` }} />
							</div>
						))}
					</div>
					<div className="flex-1" />
				</div>
			) : directories?.length === 0 ? (
				<EmptyState
					icon={FolderOpen}
					title="No configuration files"
					description="Traefik's files appear here once the server is set up."
				/>
			) : directories?.length ? (
				<div className="flex min-h-[640px] flex-col overflow-hidden rounded-lg border border-border lg:flex-row">
					<Tree
						key={treeKey}
						initialSelectedItemId={file ?? undefined}
						data={directories}
						className="w-full shrink-0 border-b border-border lg:w-64 lg:border-r lg:border-b-0"
						onSelectChange={(item) => setFile(item?.id || null)}
						folderIcon={Folder}
						itemIcon={FileText}
					/>
					<div className="min-w-0 flex-1">
						{file && isCaddy ? (
							<ShowCaddyFile
								key={file}
								path={file}
								exists={files.includes(file)}
								serverId={serverId}
								onListChange={(next) => replaceFile(file, next)}
							/>
						) : file ? (
							<ShowTraefikFile path={file} serverId={serverId} />
						) : (
							<div className="flex h-full min-h-64 flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
								<FileText className="size-5 text-muted-foreground/70" />
								Select a file to edit it.
							</div>
						)}
					</div>
				</div>
			) : null}
		</div>
	);
};
