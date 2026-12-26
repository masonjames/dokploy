import { scheduledJobs } from "node-schedule";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	runComposeBackup: vi.fn(),
	findBackupById: vi.fn(),
	findVolumeBackupById: vi.fn(),
}));

vi.mock("@dokploy/server/utils/backups/compose", () => ({
	runComposeBackup: mocks.runComposeBackup,
}));

vi.mock("@dokploy/server/services/backup", () => ({
	findBackupById: mocks.findBackupById,
}));

vi.mock("@dokploy/server/services/volume-backups", () => ({
	findVolumeBackupById: mocks.findVolumeBackupById,
}));

const { scheduleBackup } = await import("@dokploy/server/utils/backups/utils");
const { scheduleVolumeBackup } = await import(
	"@dokploy/server/utils/volume-backups/utils"
);

// node-schedule emits "error" when a job rejects. Without a listener that
// becomes an uncaught exception, which ends the Dokploy process.
const invoke = async (jobId: string) => {
	const job = scheduledJobs[jobId];
	if (!job) throw new Error(`Job ${jobId} was not scheduled`);
	await job.invoke();
};

describe("scheduled backup failures", () => {
	beforeEach(() => {
		vi.spyOn(console, "error").mockImplementation(() => {});
	});

	afterEach(() => {
		scheduledJobs["backup-1"]?.cancel();
		scheduledJobs["volume-backup-1"]?.cancel();
		vi.restoreAllMocks();
	});

	it("logs a failed database backup without rejecting or leaking credentials", async () => {
		mocks.runComposeBackup.mockRejectedValueOnce(
			new Error("failed: rclone --s3-secret-access-key=hunter2 rcat"),
		);
		mocks.findBackupById.mockResolvedValueOnce({
			backupType: "compose",
			databaseType: "mysql",
			compose: { serverId: null },
		});
		scheduleBackup({ backupId: "backup-1", schedule: "0 0 1 1 *" } as never);

		await expect(invoke("backup-1")).resolves.toBeUndefined();

		expect(mocks.runComposeBackup).toHaveBeenCalledOnce();
		const logged = vi.mocked(console.error).mock.calls.flat().join(" ");
		expect(logged).toContain("Backup backup-1 failed");
		expect(logged).not.toContain("hunter2");
	});

	it("logs a failed volume backup without rejecting", async () => {
		mocks.findVolumeBackupById
			.mockResolvedValueOnce({ cronExpression: "0 0 1 1 *" })
			.mockRejectedValueOnce(new Error("Volume backup not found"));
		await scheduleVolumeBackup("volume-backup-1");

		await expect(invoke("volume-backup-1")).resolves.toBeUndefined();

		const logged = vi.mocked(console.error).mock.calls.flat().join(" ");
		expect(logged).toContain("Volume backup volume-backup-1 failed");
	});
});
