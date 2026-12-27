import { createTRPCRouter, publicProcedure } from "@/server/api/trpc";

export const ssoRouter = createTRPCRouter({
	showSignInWithSSO: publicProcedure.query(() => false),
	enforceSSO: publicProcedure.query(() => false),
});
