import { isDeepStrictEqual } from "node:util";
import { db } from "@dokploy/server/db";
import { applications, compose } from "@dokploy/server/db/schema";
import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { isScalar, parseDocument } from "yaml";

const IMAGE_REFERENCE =
	/^(?<name>(?:[a-zA-Z0-9.-]+(?::\d+)?\/)?[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*)(?::\w[\w.-]{0,127})?(?<digest>@sha256:[a-f0-9]{64})?$/;

type ServiceImageTarget = {
	serviceId: string;
	/** The service inside a Compose file. Applications have none. */
	composeService?: string;
};

const refuse = (message: string, code: TRPCError["code"] = "BAD_REQUEST") =>
	new TRPCError({ code, message });

const parseImage = (image: string) => {
	const groups = IMAGE_REFERENCE.exec(image)?.groups;
	if (!groups?.name) return null;

	const [first = "", ...rest] = groups.name.split("/");
	const hasRegistry =
		rest.length > 0 && (/[.:]/.test(first) || first === "localhost");
	const registry = hasRegistry ? first.toLowerCase() : "docker.io";
	const path = hasRegistry ? rest.join("/") : groups.name;
	const isDockerHub =
		registry === "docker.io" || registry === "index.docker.io";

	return {
		repository: isDockerHub
			? `docker.io/${path.includes("/") ? path : `library/${path}`}`
			: `${registry}/${path}`,
		digest: groups.digest,
	};
};

/** Another repository could hold an image that reads the service's secrets. */
export const assertReplacementImage = (current: string, next: string) => {
	const nextImage = parseImage(next);
	if (!nextImage?.digest) {
		throw refuse("The new image must be pinned by a sha256 digest");
	}
	const currentImage = parseImage(current);
	if (!currentImage) {
		throw refuse(
			"The service's current image is not a plain image reference, so its repository can't be compared",
		);
	}
	if (currentImage.repository !== nextImage.repository) {
		throw refuse(
			"The new image must come from the repository that the service uses now",
		);
	}
	if (current === next) {
		throw refuse("The service already uses this image");
	}
};

const parseCompose = (composeFile: string) => {
	const document = parseDocument(composeFile, { merge: true });
	if (document.errors.length > 0) {
		throw refuse("The Compose file is not valid YAML");
	}
	// Aliases share one object in memory; copies let each use be compared.
	const content = JSON.parse(JSON.stringify(document.toJS() ?? {})) as {
		services?: Record<string, Record<string, unknown> | null>;
	};
	return { document, content };
};

const findComposeImage = (composeFile: string, composeService: string) => {
	const { document, content } = parseCompose(composeFile);
	const services = content.services ?? {};
	if (!Object.hasOwn(services, composeService)) {
		throw refuse("The Compose file has no service with this name", "NOT_FOUND");
	}
	const service = services[composeService];
	if (service?.build) {
		throw refuse("This Compose service is built, not run from an image");
	}
	const node = document.getIn(["services", composeService, "image"], true);
	if (!isScalar(node) || typeof node.value !== "string" || !node.range) {
		throw refuse("This Compose service doesn't name its own image");
	}
	return { content, image: node.value, range: node.range };
};

/** Edits the text in place, so that comments and formatting survive. */
export const replaceComposeImage = (
	composeFile: string,
	composeService: string,
	image: string,
) => {
	const { content, range } = findComposeImage(composeFile, composeService);
	const [start, end] = range;
	const updated = composeFile.slice(0, start) + image + composeFile.slice(end);

	const isShared = Object.entries(content.services ?? {}).some(
		([name, service]) => {
			const parent = service?.extends as string | { service?: string } | null;
			return (
				name !== composeService &&
				(typeof parent === "string" ? parent : parent?.service) ===
					composeService
			);
		},
	);
	const expected = structuredClone(content);
	expected.services![composeService]!.image = image;
	if (isShared || !isDeepStrictEqual(parseCompose(updated).content, expected)) {
		throw refuse(
			"Other parts of the Compose file reuse this service's image, so it can't be changed alone",
		);
	}
	return updated;
};

/** Returns the image that Dokploy deploys for a service, or refuses it. */
export const findServiceImage = async ({
	serviceId,
	composeService,
}: ServiceImageTarget) => {
	const application = await db.query.applications.findFirst({
		where: eq(applications.applicationId, serviceId),
		columns: {
			name: true,
			serverId: true,
			sourceType: true,
			dockerImage: true,
		},
	});
	if (application) {
		if (composeService) {
			throw refuse("An application has no Compose service");
		}
		if (application.sourceType !== "docker") {
			throw refuse(
				"Dokploy builds this application from source, so its image can't be changed",
			);
		}
		if (!application.dockerImage) {
			throw refuse("This application has no image yet");
		}
		return {
			type: "application" as const,
			name: application.name,
			serverId: application.serverId,
			image: application.dockerImage,
		};
	}

	const composeRow = await db.query.compose.findFirst({
		where: eq(compose.composeId, serviceId),
		columns: {
			name: true,
			serverId: true,
			sourceType: true,
			composeFile: true,
		},
	});
	if (!composeRow) {
		throw refuse("Application or Compose service not found", "NOT_FOUND");
	}
	if (!composeService) {
		throw refuse("Name the service inside the Compose file");
	}
	if (composeRow.sourceType !== "raw") {
		throw refuse(
			"Dokploy reads this Compose file from Git, so its image can't be changed here",
		);
	}
	return {
		type: "compose" as const,
		name: composeRow.name,
		serverId: composeRow.serverId,
		composeFile: composeRow.composeFile,
		image: findComposeImage(composeRow.composeFile, composeService).image,
	};
};

/** Saves the new image only if nothing changed since it was checked. */
export const replaceServiceImage = async ({
	serviceId,
	composeService,
	expectedImage,
	newImage,
}: ServiceImageTarget & { expectedImage: string; newImage: string }) => {
	const service = await findServiceImage({ serviceId, composeService });
	if (service.image !== expectedImage) {
		throw refuse(
			"The service's current image is not the expected one",
			"CONFLICT",
		);
	}
	assertReplacementImage(service.image, newImage);

	const updated =
		service.type === "application"
			? await db
					.update(applications)
					.set({ dockerImage: newImage })
					.where(
						and(
							eq(applications.applicationId, serviceId),
							eq(applications.sourceType, "docker"),
							eq(applications.dockerImage, expectedImage),
						),
					)
					.returning({ id: applications.applicationId })
			: await db
					.update(compose)
					.set({
						composeFile: replaceComposeImage(
							service.composeFile,
							composeService!,
							newImage,
						),
					})
					.where(
						and(
							eq(compose.composeId, serviceId),
							eq(compose.sourceType, "raw"),
							eq(compose.composeFile, service.composeFile),
						),
					)
					.returning({ id: compose.composeId });
	if (updated.length !== 1) {
		throw refuse("The service changed during the update", "CONFLICT");
	}
	return service;
};
