import { createApiKey, findOwner } from "@dokploy/server";
import { db } from "@dokploy/server/db";
import {
	apikey,
	applications,
	compose,
	environments,
	projects,
} from "@dokploy/server/db/schema";
import { API_KEY_UPDATE_ONLY_ROLE } from "@dokploy/server/lib/access-control";
import { findMemberByUserId } from "@dokploy/server/services/permission";
import { and, eq, inArray, ne, sql } from "drizzle-orm";

(async () => {
	try {
		const name = process.argv[2]?.trim();
		const serviceIds = [...new Set(process.argv.slice(3))];

		if (!name || serviceIds.length === 0) {
			console.error(
				"Usage: pnpm run create-update-only-key <name> <applicationId|composeId>...",
			);
			process.exit(1);
		}

		const services = (
			await Promise.all(
				(
					[
						[applications, applications.applicationId],
						[compose, compose.composeId],
					] as const
				).map(([table, id]) =>
					db
						.select({ id, organizationId: projects.organizationId })
						.from(table)
						.innerJoin(
							environments,
							eq(table.environmentId, environments.environmentId),
						)
						.innerJoin(projects, eq(environments.projectId, projects.projectId))
						.where(inArray(id, serviceIds)),
				),
			)
		).flat();
		const unknown = serviceIds.filter(
			(serviceId) => !services.some(({ id }) => id === serviceId),
		);
		if (unknown.length > 0) {
			console.error(
				`Not an application or Compose service: ${unknown.join(", ")}`,
			);
			process.exit(1);
		}
		const [organizationId, ...others] = new Set(
			services.map((service) => service.organizationId),
		);
		if (!organizationId || others.length > 0) {
			console.error("A key can only update services of one organization");
			process.exit(1);
		}

		const { userId } = await findOwner();
		await findMemberByUserId(userId, organizationId);
		const { id, key } = await createApiKey(userId, {
			name,
			metadata: { organizationId },
			access: {
				type: "role",
				role: API_KEY_UPDATE_ONLY_ROLE,
				resources: {
					accessedProjects: [],
					accessedEnvironments: [],
					accessedServices: serviceIds,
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
					sql`${apikey.access} ->> 'role' = ${API_KEY_UPDATE_ONLY_ROLE}`,
				),
			);

		console.log(key);
		process.exit(0);
	} catch (error) {
		console.error("Error creating the update-only key", error);
		process.exit(1);
	}
})();
