import type { ReactNode } from "react";

export const SignInWithSSO = ({
	children,
}: {
	enforce?: boolean;
	children?: (openSSO: () => void) => ReactNode;
}) => <>{children?.(() => {})}</>;
