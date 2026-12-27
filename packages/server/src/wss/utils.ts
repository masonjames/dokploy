import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { paths } from "@dokploy/server/constants";

export const getShell = () => {
	switch (os.platform()) {
		case "win32":
			return "powershell.exe";
		case "darwin":
			return "zsh";
		default:
			return "bash";
	}
};

// public-ip's own timeout does not always end an IPv6 lookup on a blocked network.
const endLookupAfter = <T>(lookup: Promise<T>, ms: number) =>
	Promise.race([
		lookup,
		sleep(ms, undefined, { ref: false }).then((): never => {
			throw new Error("The lookup timed out");
		}),
	]);

export const getPublicIpWithFallback = async () => {
	// @ts-ignore
	let ip = null;
	try {
		ip = await endLookupAfter((await import("public-ip")).publicIpv4(), 6000);
	} catch (error) {
		console.log(
			"Error obtaining public IPv4 address, falling back to IPv6",
			// @ts-ignore
			error.message,
		);
		try {
			ip = await endLookupAfter((await import("public-ip")).publicIpv6(), 6000);
		} catch (error) {
			// @ts-ignore
			console.error("Error obtaining public IPv6 address", error.message);
			ip = null;
		}
	}
	return ip;
};

export const readValidDirectory = (
	directory: string,
	serverId?: string | null,
) => {
	if (!/^[\w/. :[\]+@~(),=%-]{1,500}$/.test(directory)) {
		return false;
	}

	const { BASE_PATH } = paths(!!serverId);

	const resolvedBase = path.resolve(BASE_PATH);
	const resolvedDir = path.resolve(directory);

	return (
		resolvedDir === resolvedBase ||
		resolvedDir.startsWith(resolvedBase + path.sep)
	);
};
