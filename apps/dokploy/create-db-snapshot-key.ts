import { createApiKey, findOwner } from "@dokploy/server";
import { db } from "@dokploy/server/db";
import { apikey } from "@dokploy/server/db/schema";
import { API_KEY_DB_SNAPSHOT_ROLE } from "@dokploy/server/lib/access-control";
import { and, eq, ne, sql } from "drizzle-orm";

const usage =
	"Usage: pnpm run create-db-snapshot-key [--revoke] <name>";

(async () => {
	try {
		const args = process.argv.slice(2);
		const revoke = args[0] === "--revoke";
		const nameArgs = revoke ? args.slice(1) : args;

		if (nameArgs.length !== 1) {
			console.error(usage);
			process.exit(1);
		}

		const name = nameArgs[0]?.trim();
		if (!name) {
			console.error(usage);
			process.exit(1);
		}

		const { userId, organizationId } = await findOwner();

		if (revoke) {
			await db
				.delete(apikey)
				.where(
					and(
						eq(apikey.referenceId, userId),
						eq(apikey.name, name),
						sql`${apikey.access} ->> 'role' = ${API_KEY_DB_SNAPSHOT_ROLE}`,
					),
				);
			process.exit(0);
		}

		const { id, key } = await createApiKey(userId, {
			name,
			metadata: { organizationId },
			access: {
				type: "role",
				role: API_KEY_DB_SNAPSHOT_ROLE,
				resources: {
					accessedProjects: [],
					accessedEnvironments: [],
					accessedServices: [],
				},
			},
			rateLimitEnabled: false,
		});

		// An installer that runs again must not leave its earlier key working.
		await db
			.delete(apikey)
			.where(
				and(
					eq(apikey.referenceId, userId),
					eq(apikey.name, name),
					ne(apikey.id, id),
					sql`${apikey.access} ->> 'role' = ${API_KEY_DB_SNAPSHOT_ROLE}`,
				),
			);

		console.log(key);
		process.exit(0);
	} catch (error) {
		console.error("Error managing the DB-snapshot key", error);
		process.exit(1);
	}
})();
