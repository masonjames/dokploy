import {
	createDatabaseSnapshot,
	createDatabaseSnapshotInputSchema,
	deleteDatabaseSnapshot,
	deleteDatabaseSnapshotInputSchema,
	isDbSnapshotAccess,
	isInstanceOwner,
	listDatabaseSnapshots,
	restoreDatabaseSnapshot,
	restoreDatabaseSnapshotInputSchema,
} from "@dokploy/server";
import { TRPCError } from "@trpc/server";
import { createTRPCRouter, selfHostedProcedure } from "../trpc";

const dbSnapshotCallerProcedure = selfHostedProcedure.use(
	async ({ ctx, next }) => {
		const apiKey = ctx.session.restrictedApiKey;
		const allowed = apiKey
			? isDbSnapshotAccess(apiKey.access)
			: !ctx.session.oauthClientId && (await isInstanceOwner(ctx.user.id));
		if (!allowed) {
			throw new TRPCError({
				code: "FORBIDDEN",
				message:
					"Only the instance owner or a DB-snapshot API key can do this",
			});
		}
		return next();
	},
);

export const dbSnapshotRouter = createTRPCRouter({
	create: dbSnapshotCallerProcedure
		.input(createDatabaseSnapshotInputSchema)
		.mutation(({ input }) => createDatabaseSnapshot(input ?? {})),

	list: dbSnapshotCallerProcedure.query(() => listDatabaseSnapshots()),

	restore: dbSnapshotCallerProcedure
		.input(restoreDatabaseSnapshotInputSchema)
		.mutation(({ input }) => restoreDatabaseSnapshot(input)),

	delete: dbSnapshotCallerProcedure
		.input(deleteDatabaseSnapshotInputSchema)
		.mutation(({ input }) => deleteDatabaseSnapshot(input)),
});
