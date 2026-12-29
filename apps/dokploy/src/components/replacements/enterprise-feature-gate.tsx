export const EnterpriseFeatureLocked = ({
	title,
}: {
	title: string;
	description?: string;
	compact?: boolean;
}) => (
	<p className="text-sm text-muted-foreground">
		{title} is not part of this build.
	</p>
);
