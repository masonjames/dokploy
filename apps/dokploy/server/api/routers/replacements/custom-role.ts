import { createTRPCRouter, protectedProcedure } from "@/server/api/trpc";

export const customRoleRouter = createTRPCRouter({
	all: protectedProcedure.query(
		(): { role: string; memberCount: number }[] => [],
	),
});
