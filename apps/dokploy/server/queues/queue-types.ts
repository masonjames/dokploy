import type { ImmutableApplicationReleaseGuard } from "@dokploy/server";

export type ImmutableReleaseDeploymentGuard =
	ImmutableApplicationReleaseGuard & { attempt: number };

type DeployJob =
	| {
			applicationId: string;
			titleLog: string;
			descriptionLog: string;
			server?: boolean;
			type: "deploy" | "redeploy";
			applicationType: "application";
			/** Set when the caller must know the deployment before it starts. */
			deploymentId?: string;
			serverId?: string;
			releaseGuard?: ImmutableReleaseDeploymentGuard;
	  }
	| {
			composeId: string;
			titleLog: string;
			descriptionLog: string;
			server?: boolean;
			type: "deploy" | "redeploy";
			applicationType: "compose";
			deploymentId?: string;
			serverId?: string;
			freshVolumes?: boolean;
	  }
	| {
			applicationId: string;
			titleLog: string;
			descriptionLog: string;
			server?: boolean;
			type: "deploy" | "redeploy";
			applicationType: "application-preview";
			previewDeploymentId: string;
			serverId?: string;
	  };

export type DeploymentJob = DeployJob;
