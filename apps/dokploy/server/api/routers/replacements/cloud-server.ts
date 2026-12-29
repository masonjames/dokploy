import { createTRPCRouter, protectedProcedure } from "@/server/api/trpc";
import { unavailableMutation, unavailableQuery } from "./unavailable";

interface Zone {
	id: string;
	name: string;
	city: string;
	country: string;
	countryCode: string;
	description: string;
	continent: string;
	plans: string[];
}

// Only the Dokploy Cloud screens call these, and a self-hosted server never shows them.
export const cloudServerRouter = createTRPCRouter({
	creditBalance: protectedProcedure.query(() => 0),
	firewall: unavailableQuery<{
		enabled: boolean;
		rules: any[];
		systemRules: any[];
	}>(),
	getDataCenters: unavailableQuery<Zone[]>(),
	getPlans: unavailableQuery<any[]>(),
	list: unavailableQuery<any[]>(),
	powerActionStatus: unavailableQuery<any>(),
	upgradeOptions: unavailableQuery<any>(),
	upgradePreview: unavailableQuery<any>(),
	vmInfo: unavailableQuery<any>(),
	delete: unavailableMutation<any>(),
	disableFirewall: unavailableMutation<any>(),
	powerAction: unavailableMutation<any>(),
	purchase: unavailableMutation<any>(),
	reconnect: unavailableMutation<any>(),
	updateFirewall: unavailableMutation<any>(),
	upgrade: unavailableMutation<any>(),
});
