import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	clients: [] as Array<{ end: ReturnType<typeof vi.fn> }>,
	execResult: [] as [Error?, unknown?],
}));

vi.mock("@dokploy/server/services/server", () => ({
	findServerById: vi.fn().mockResolvedValue({
		ipAddress: "192.0.2.10",
		port: 22,
		username: "fixture",
		sshKeyId: "ssh-key-id",
		sshKey: { privateKey: "fixture-private-key" },
	}),
}));

vi.mock("ssh2", () => ({
	Client: class Client {
		private ready?: () => void;
		end = vi.fn();

		constructor() {
			state.clients.push(this);
		}

		on(event: string, callback: () => void) {
			if (event === "error") void callback;
			return this;
		}

		once(event: string, callback: () => void) {
			if (event === "ready") this.ready = callback;
			return this;
		}

		connect() {
			queueMicrotask(() => this.ready?.());
			return this;
		}

		off() {
			return this;
		}

		exec(
			_command: string,
			callback: (error?: Error, stream?: unknown) => void,
		) {
			callback(...state.execResult);
		}
	},
}));

import { execAsyncRemote } from "@dokploy/server/utils/process/execAsync";

const createChannel = () =>
	Object.assign(new EventEmitter(), {
		stderr: new EventEmitter(),
		close: vi.fn(),
	});

describe("execAsyncRemote abort", () => {
	it("leaves no abort listener when exec setup fails", async () => {
		state.execResult = [new Error("fixture exec failure")];
		const controller = new AbortController();
		const addSpy = vi.spyOn(controller.signal, "addEventListener");

		await expect(
			execAsyncRemote(
				"server-id",
				"true",
				undefined,
				undefined,
				controller.signal,
			),
		).rejects.toThrow("SSH connection error: fixture exec failure");

		expect(addSpy).not.toHaveBeenCalled();
	});

	it("closes only its own channel, not the shared connection", async () => {
		const channel = createChannel();
		state.execResult = [undefined, channel];
		const controller = new AbortController();
		const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
		const command = execAsyncRemote(
			"server-id",
			"true",
			undefined,
			undefined,
			controller.signal,
		);
		await vi.waitFor(() => expect(channel.listenerCount("data")).toBe(1));

		controller.abort();

		await expect(command).rejects.toThrow("build lock loss");
		expect(channel.close).toHaveBeenCalledOnce();
		expect(state.clients.at(-1)?.end).not.toHaveBeenCalled();
		channel.emit("close", null);
		expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
	});
});
