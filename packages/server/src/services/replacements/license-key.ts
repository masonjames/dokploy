import { db } from "@dokploy/server/db";
import { organization } from "@dokploy/server/db/schema";
import { eq } from "drizzle-orm";

export const hasValidLicense = async (_organizationId: string) => false;

export const resolveOrganizationDefaultRole = async (
	organizationId: string,
): Promise<string> => {
	const row = await db.query.organization.findFirst({
		where: eq(organization.id, organizationId),
		columns: { defaultRole: true },
	});
	return row?.defaultRole === "admin" ? "admin" : "member";
};
