import { createTRPCRouter, protectedProcedure } from "@/server/api/trpc";

export const licenseKeyRouter = createTRPCRouter({
	haveValidLicenseKey: protectedProcedure.query(() => false),
});
