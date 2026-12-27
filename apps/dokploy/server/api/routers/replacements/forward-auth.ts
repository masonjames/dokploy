import { createTRPCRouter } from "@/server/api/trpc";
import { unavailableMutation, unavailableQuery } from "./unavailable";

export const forwardAuthRouter = createTRPCRouter({
	status: unavailableQuery<any>(),
	disable: unavailableMutation<any>(),
	enable: unavailableMutation<any>(),
	setAllowlist: unavailableMutation<any>(),
	setPreviewEnabled: unavailableMutation<any>(),
});
