import { createApiKey, findOwner } from "@dokploy/server";
import { db } from "@dokploy/server/db";
import { apikey } from "@dokploy/server/db/schema";
import { and, eq, ne, sql } from "drizzle-orm";

(async () => {
	try {
		const name = process.argv[2]?.trim();

		if (!name) {
			console.error("Usage: pnpm run create-read-only-key <name>");
			process.exit(1);
		}

		const { userId, organizationId } = await findOwner();
		const { id, key } = await createApiKey(userId, {
			name,
			metadata: { organizationId },
			access: { type: "readOnly", resources: null },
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
					sql`${apikey.access} ->> 'type' = 'readOnly'`,
				),
			);

		console.log(key);
		process.exit(0);
	} catch (error) {
		console.error("Error creating the read-only key", error);
		process.exit(1);
	}
})();
