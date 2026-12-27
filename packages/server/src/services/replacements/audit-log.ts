import type {
	AuditAction,
	AuditResourceType,
	AuditStatus,
} from "@dokploy/server/db/schema";
import type { AuditStreamEvent } from "@dokploy/server/lib/audit-stream";
import type { AuditSnapshot } from "./audit-changes";

export type { AuditAction, AuditResourceType };

interface AuditEvent {
	action: AuditAction;
	resourceType: AuditResourceType;
	resourceId?: string;
	resourceName?: string;
	metadata?: Record<string, unknown>;
	operation?: string;
	status?: AuditStatus;
	request?: Partial<AuditStreamEvent>;
}

export const createAuditLog = async (
	_event: AuditEvent & {
		organizationId: string;
		userId: string | null;
		userEmail: string;
		userRole: string;
		requestId?: string;
		snapshot?: AuditSnapshot;
	},
) => {};

export const auditAccountEvent = async (
	_account: { userId: string } | { email: string },
	_event: AuditEvent,
) => {};
