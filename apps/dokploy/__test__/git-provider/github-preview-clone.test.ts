import { execSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cloneGithubRepository } from "@dokploy/server/utils/providers/github";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@dokploy/server/services/github", () => ({
	findGithubById: async () => ({
		githubUrl: "https://github.com",
		githubAppId: 1,
		githubPrivateKey: "key",
		githubInstallationId: "1",
	}),
}));
vi.mock("@octokit/auth-app", () => ({ createAppAuth: vi.fn() }));
vi.mock("octokit", () => ({
	Octokit: class {
		auth = async () => ({ token: "token" });
	},
}));

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(path.join(tmpdir(), "preview-clone-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

it.each(["sha1", "sha256"])("clones a %s pull request", async (format) => {
	const git = "git -c user.name=test -c user.email=test@example.com";
	execSync(
		`git init -q --object-format=${format} repo && cd repo &&
		${git} commit -q --allow-empty -m base &&
		git checkout -q --detach && touch preview.txt && git add . &&
		${git} commit -q -m pr && git update-ref refs/pull/42/head HEAD &&
		git checkout -q -`,
		{ cwd: dir },
	);
	const outputPath = path.join(dir, "code");

	const command = await cloneGithubRepository({
		appName: "preview",
		owner: "acme",
		repository: "web",
		branch: "feature",
		githubId: "github",
		enableSubmodules: false,
		serverId: null,
		outputPathOverride: outputPath,
		pullRequestNumber: "42",
	});
	// The command sets its own GIT_CONFIG_* variables, so the redirect is in a file.
	const gitConfig = path.join(dir, "gitconfig");
	writeFileSync(
		gitConfig,
		`[url "file://${dir}/repo"]\n\tinsteadOf = https://github.com/acme/web.git\n`,
	);
	execSync(command, {
		env: {
			...process.env,
			DOKPLOY_BUILD_TMPDIR: dir,
			GIT_CONFIG_GLOBAL: gitConfig,
		},
	});

	expect(existsSync(path.join(outputPath, "preview.txt"))).toBe(true);
});
