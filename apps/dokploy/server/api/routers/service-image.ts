import { findServiceImage, replaceServiceImage } from "@dokploy/server";
import { db } from "@dokploy/server/db";
import { deployments } from "@dokploy/server/db/schema";
import { checkServicePermissionAndAccess } from "@dokploy/server/services/permission";
import { TRPCError } from "@trpc/server";
import { and, eq, or } from "drizzle-orm";
import { nanoid } from "nanoid";
import { z } from "zod";
import { audit } from "@/server/api/utils/audit";
import type { DeploymentJob } from "@/server/queues/queue-types";
import {
	getJobsByApplicationId,
	getJobsByComposeId,
	myQueue,
} from "@/server/queues/queueSetup";
import { createTRPCRouter, selfHostedProcedure } from "../trpc";

const targetSchema = z.object({
	serviceId: z.string().min(1).describe("The applicationId or composeId"),
	composeService: z
		.string()
		.min(1)
		.optional()
		.describe("The service's name inside the Compose file"),
});

const image = z.string().min(1).max(512);

const updateSchema = targetSchema
	.extend({ expectedImage: image, newImage: image })
	.strict();

const statusSchema = targetSchema
	.extend({ deploymentId: z.string().min(1).optional() })
	.strict();

const ofService = (serviceId: string) =>
	or(
		eq(deployments.applicationId, serviceId),
		eq(deployments.composeId, serviceId),
	);

const isBeingDeployed = async (serviceId: string) => {
	const running = await db.query.deployments.findFirst({
		where: and(ofService(serviceId), eq(deployments.status, "running")),
		columns: { deploymentId: true },
	});
	if (running) return true;
	const jobs = await Promise.all([
		getJobsByApplicationId(serviceId),
		getJobsByComposeId(serviceId),
	]);
	return jobs.flat().length > 0;
};

const findDeploymentState = async (serviceId: string, deploymentId: string) => {
	// Read before the row, so that a job that starts in between is not missed.
	const job = await myQueue.getJob(deploymentId);
	const jobState = await job?.getState();
	const deployment = await db.query.deployments.findFirst({
		where: and(
			ofService(serviceId),
			eq(deployments.deploymentId, deploymentId),
		),
		columns: { status: true, startedAt: true, finishedAt: true },
	});
	if (deployment) return { deploymentId, ...deployment };

	const jobServiceId =
		job &&
		(job.data.applicationType === "compose"
			? job.data.composeId
			: job.data.applicationId);
	// "missing": Dokploy restarted or its queue was emptied before the job ran.
	let status: "waiting" | "error" | "missing" = "missing";
	if (jobServiceId === serviceId) {
		if (jobState === "waiting" || jobState === "active") status = "waiting";
		if (jobState === "failed") status = "error";
	}
	return { deploymentId, status, startedAt: null, finishedAt: null };
};

const updating = new Set<string>();

export const serviceImageRouter = createTRPCRouter({
	update: selfHostedProcedure
		.input(updateSchema)
		.mutation(async ({ input, ctx }) => {
			const { serviceId } = input;
			await checkServicePermissionAndAccess(ctx, serviceId, {
				service: ["create"],
				deployment: ["create"],
			});

			const busy = new TRPCError({
				code: "CONFLICT",
				message: "A deployment of this service is waiting or running",
			});
			if (updating.has(serviceId)) throw busy;
			updating.add(serviceId);
			try {
				if (await isBeingDeployed(serviceId)) throw busy;
				const service = await replaceServiceImage(input);

				const deploymentId = nanoid();
				const job = {
					deploymentId,
					titleLog: "Image update",
					descriptionLog: `${input.expectedImage} to ${input.newImage}`,
					type: "deploy" as const,
					server: !!service.serverId,
					serverId: service.serverId ?? undefined,
				};
				const jobData: DeploymentJob =
					service.type === "application"
						? {
								...job,
								applicationType: "application",
								applicationId: serviceId,
							}
						: { ...job, applicationType: "compose", composeId: serviceId };
				await myQueue.add("deployments", jobData, { jobId: deploymentId });

				await audit(ctx, {
					action: "deploy",
					resourceType: service.type,
					resourceId: serviceId,
					resourceName: service.name,
				});
				return { deploymentId };
			} finally {
				updating.delete(serviceId);
			}
		}),

	status: selfHostedProcedure
		.input(statusSchema)
		.query(async ({ input, ctx }) => {
			const { serviceId, deploymentId } = input;
			await checkServicePermissionAndAccess(ctx, serviceId, {
				service: ["read"],
				deployment: ["read"],
			});
			const service = await findServiceImage(input);
			return {
				image: service.image,
				deployment: deploymentId
					? await findDeploymentState(serviceId, deploymentId)
					: null,
			};
		}),
});
