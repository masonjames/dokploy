interface Profile {
	resourceLimitsOverride?: boolean;
	canOverride?: boolean;
	limits?: Record<string, string | null>;
}

export const useResourceProfile = (
	_id: string,
	_type: string,
): { data: Profile | undefined } => ({ data: undefined });

export const ResourceProfileNotice = (_props: { id: string; type: string }) =>
	null;
