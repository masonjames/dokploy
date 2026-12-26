import { withPreviewDeploymentLock } from "../../services/preview-deployment";
import type { BuildAdmissionContext } from "../process/build-admission";
import { type ApplicationNested, mechanizeDockerContainer } from ".";

export const mechanizePreviewDockerContainer = async (
	application: ApplicationNested,
	previewDeploymentId: string,
	context: BuildAdmissionContext,
) => {
	const deployed = await mechanizeDockerContainer(
		application,
		context,
		(mutate) => withPreviewDeploymentLock(previewDeploymentId, mutate),
	);
	return deployed !== false;
};
