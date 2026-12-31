import {
	restoreDatabaseSnapshot,
	restoreDatabaseSnapshotInputSchema,
} from "@dokploy/server/services/db-snapshot";
import { TRPCError } from "@trpc/server";

const usage =
	"Usage: pnpm run restore-db-snapshot <snapshotId> <expectedSha256>";

(async () => {
	try {
		const args = process.argv.slice(2);
		if (args.length !== 2) {
			console.error(usage);
			process.exit(1);
		}

		const parsed = restoreDatabaseSnapshotInputSchema.safeParse({
			snapshotId: args[0],
			expectedSha256: args[1],
		});
		if (!parsed.success) {
			console.error("Invalid snapshotId or expectedSha256");
			process.exit(1);
		}

		const result = await restoreDatabaseSnapshot(parsed.data);
		console.log(JSON.stringify(result));
		process.exit(0);
	} catch (error) {
		if (error instanceof TRPCError) {
			console.error(error.message);
		} else {
			console.error("Failed to restore database snapshot");
		}
		process.exit(1);
	}
})();
