import { getPublicIpWithFallback } from "@dokploy/server/wss/utils";
import { publicIpv4, publicIpv6 } from "public-ip";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("public-ip", () => ({ publicIpv4: vi.fn(), publicIpv6: vi.fn() }));
vi.mock("node:timers/promises", () => ({
	setTimeout: (ms: number) =>
		new Promise<void>((resolve) => setTimeout(resolve, ms)),
}));

afterEach(() => {
	vi.useRealTimers();
});

it("gives up on lookups that never end", async () => {
	vi.useFakeTimers();
	vi.mocked(publicIpv4).mockReturnValue(new Promise(() => {}) as never);
	vi.mocked(publicIpv6).mockReturnValue(new Promise(() => {}) as never);

	const ip = getPublicIpWithFallback();
	await vi.advanceTimersByTimeAsync(12_000);

	await expect(ip).resolves.toBeNull();
});

it("falls back to IPv6", async () => {
	vi.mocked(publicIpv4).mockRejectedValue(new Error("blocked"));
	vi.mocked(publicIpv6).mockResolvedValue("2001:db8::10");

	await expect(getPublicIpWithFallback()).resolves.toBe("2001:db8::10");
});
