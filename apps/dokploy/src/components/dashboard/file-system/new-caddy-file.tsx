import { Plus } from "lucide-react";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { RadioGroup, RadioGroupItem } from "~/components/ui/radio-group";

const FOLDERS = {
	global: "Options for every site, such as trusted proxies or key types.",
	sites: "Sites of your own, beside the ones Dokploy generates.",
};

type Folder = keyof typeof FOLDERS;

interface Props {
	root: string;
	taken: string[];
	onCreate: (path: string) => void;
}

export const NewCaddyFile = ({ root, taken, onCreate }: Props) => {
	const [open, setOpen] = useState(false);
	const [folder, setFolder] = useState<Folder>("sites");
	const [name, setName] = useState("");
	const path = `${root}/${folder}/${name}.caddy`;
	const error =
		name && !/^\w[\w.-]*$/.test(name)
			? "Use letters, digits, dots, dashes and underscores, and start with a letter or digit."
			: taken.includes(path)
				? "A file with this name already exists."
				: undefined;

	return (
		<Dialog
			open={open}
			onOpenChange={(value) => {
				setOpen(value);
				setName("");
			}}
		>
			<DialogTrigger asChild>
				<Button variant="outline" size="xs">
					<Plus className="size-3.5" />
					New file
				</Button>
			</DialogTrigger>
			<DialogContent className="sm:max-w-md">
				<form
					className="flex flex-col gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						onCreate(path);
						setOpen(false);
						setName("");
					}}
				>
					<DialogHeader>
						<DialogTitle>New Caddy file</DialogTitle>
						<DialogDescription>
							The file is created when you save it, and only if Caddy accepts
							it.
						</DialogDescription>
					</DialogHeader>
					<RadioGroup
						value={folder}
						onValueChange={(value) => setFolder(value as Folder)}
					>
						{(Object.keys(FOLDERS) as Folder[]).map((option) => (
							<Label
								key={option}
								htmlFor={`caddy-folder-${option}`}
								className="flex cursor-pointer items-start gap-2.5 font-normal"
							>
								<RadioGroupItem
									id={`caddy-folder-${option}`}
									value={option}
									className="mt-0.5"
								/>
								<span className="flex flex-col gap-1">
									<span className="font-mono text-xs">{option}/</span>
									<span className="text-xs text-muted-foreground">
										{FOLDERS[option]}
									</span>
								</span>
							</Label>
						))}
					</RadioGroup>
					<div className="flex flex-col gap-2">
						<Label htmlFor="caddy-file-name">Name</Label>
						<div className="flex items-center gap-2">
							<Input
								id="caddy-file-name"
								autoFocus
								placeholder="cloudflare"
								value={name}
								onChange={(event) => setName(event.target.value)}
								aria-invalid={!!error}
							/>
							<span className="font-mono text-xs text-muted-foreground">
								.caddy
							</span>
						</div>
						{error && <p className="text-xs text-destructive">{error}</p>}
					</div>
					<DialogFooter>
						<Button type="submit" disabled={!name || !!error}>
							Create
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
};
