import { readdirSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "../../../..");

const proprietaryFolders = (folder: string): string[] =>
	readdirSync(folder, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && entry.name !== "node_modules")
		.flatMap(({ name }) => {
			const child = path.join(folder, name);
			return name === "proprietary" ? [child] : proprietaryFolders(child);
		});

it("ships none of upstream's proprietary folders", () => {
	expect(
		["apps", "packages"].flatMap((name) =>
			proprietaryFolders(path.join(root, name)),
		),
	).toEqual([]);
});
