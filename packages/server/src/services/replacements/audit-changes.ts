export interface AuditChange {
	field: string;
}

export interface AuditSnapshot {
	id?: string;
}

export const takeAuditSnapshot = async (
	..._args: unknown[]
): Promise<AuditSnapshot | undefined> => undefined;
