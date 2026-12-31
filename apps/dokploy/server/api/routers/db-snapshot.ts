import { isInstanceOwner } from "@dokploy/server";
import { isDbSnapshotAccess } from "@dokploy/server/services/api-key-access";
import {
	createDatabaseSnapshot,
	createDatabaseSnapshotInputSchema,
	deleteDatabaseSnapshot,
	deleteDatabaseSnapshotInputSchema,
	listDatabaseSnapshots,
	restoreDatabaseSnapshot,
	restoreDatabaseSnapshotInputSchema,
} from "@dokploy/server/services/db-snapshot";
import { TRPCError } from "@trpc/server";
import packageInfo from "../../../package.json";
import { createTRPCRouter, selfHostedProcedure } from "../trpc";

const dbSnapshotCallerProcedure = selfHostedProcedure.use(
	async ({ ctx, next }) => {
		const apiKey = ctx.session.restrictedApiKey;
		const allowed =
			(apiKey
				? isDbSnapshotAccess(apiKey.access)
				: !ctx.session.oauthClientId) && (await isInstanceOwner(ctx.user.id));
		if (!allowed) {
			throw new TRPCError({
				code: "FORBIDDEN",
				message:
					"Only the instance owner or an owner's DB-snapshot API key can do this",
			});
		}
		return next();
	},
);

export const dbSnapshotRouter = createTRPCRouter({
	create: dbSnapshotCallerProcedure
		.input(createDatabaseSnapshotInputSchema)
		.mutation(({ input }) =>
			createDatabaseSnapshot(input ?? {}, {
				dokployVersion: packageInfo.version,
			}),
		),

	list: dbSnapshotCallerProcedure.query(() => listDatabaseSnapshots()),

	restore: dbSnapshotCallerProcedure
		.input(restoreDatabaseSnapshotInputSchema)
		.mutation(({ input }) => restoreDatabaseSnapshot(input)),

	delete: dbSnapshotCallerProcedure
		.input(deleteDatabaseSnapshotInputSchema)
		.mutation(({ input }) => deleteDatabaseSnapshot(input)),
});
