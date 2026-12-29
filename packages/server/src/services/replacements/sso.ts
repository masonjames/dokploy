import { db } from "@dokploy/server/db";
import { organization } from "@dokploy/server/db/schema";
import { eq } from "drizzle-orm";

export const getOrganizationOwnerId = async (organizationId: string) => {
	const [row] = await db
		.select({ ownerId: organization.ownerId })
		.from(organization)
		.where(eq(organization.id, organizationId));
	return row?.ownerId ?? null;
};
