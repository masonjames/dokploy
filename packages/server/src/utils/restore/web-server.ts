import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { IS_CLOUD, paths } from "@dokploy/server/constants";
import { ENCRYPTION_KEY_BACKUP_FILE } from "@dokploy/server/lib/encryption";
import {
	DOKPLOY_RESET_SQL,
	TERMINATE_OTHERS_SQL,
} from "@dokploy/server/services/db-snapshot";
import type { Destination } from "@dokploy/server/services/destination";
import { reloginAllRegistries } from "@dokploy/server/services/registry";
import {
	assertDokployReloadSupported,
	reloadDockerResource,
} from "@dokploy/server/services/settings";
import { quote } from "shell-quote";
import {
	getDownloadRemote,
	getRcloneFlags,
	getS3CredentialsOptions,
} from "../backups/utils";
import { execAsync } from "../process/execAsync";

const RESTART_DELAY_MS = 3000;

// Kept when the backup has no copy: backups leave these out, or they belong to
// the running server.
const KEPT_PATHS = [
	`/${ENCRYPTION_KEY_BACKUP_FILE}`,
	"/volume-backups/***",
	"/db-snapshots/***",
	"/agent/***",
];

export const restoreWebServerBackup = async (
	destination: Destination,
	backupFile: string,
	emit: (log: string) => void,
) => {
	if (IS_CLOUD) {
		return;
	}
	try {
		const backupPath = getDownloadRemote(destination, backupFile);
		const rcloneFlags = getRcloneFlags(
			destination,
			backupPath,
			await getS3CredentialsOptions(),
		);
		const { BASE_PATH } = paths();

		// Create a temporary directory outside of BASE_PATH
		const tempDir = await mkdtemp(join(tmpdir(), "dokploy-restore-"));

		try {
			emit("Starting restore...");
			emit(`Backup path: ${backupPath}`);
			emit(`Temp directory: ${tempDir}`);

			// Create temp directory
			emit("Creating temporary directory...");
			await execAsync(`mkdir -p ${tempDir}`);

			// Download backup from S3
			emit("Downloading backup from S3...");
			await execAsync(
				`rclone copyto ${rcloneFlags.join(" ")} ${quote([backupPath])} ${quote([`${tempDir}/${backupFile}`])}`,
			);

			// List files before extraction
			emit("Listing files before extraction...");
			const { stdout: beforeFiles } = await execAsync(`ls -la ${tempDir}`);
			emit(`Files before extraction: ${beforeFiles}`);

			// Extract backup
			emit("Extracting backup...");
			await execAsync(
				`cd ${quote([tempDir])} && unzip ${quote([backupFile])} > /dev/null 2>&1`,
			);

			emit("Validating backup before wiping target directory...");

			// Check if database.sql.gz exists and decompress it
			const { stdout: hasGzFile } = await execAsync(
				`ls ${tempDir}/database.sql.gz || true`,
			);
			if (hasGzFile.includes("database.sql.gz")) {
				emit("Found compressed database file, decompressing...");
				await execAsync(`cd ${tempDir} && gunzip database.sql.gz`);
			}

			// Verify database file exists
			const { stdout: hasSqlFile } = await execAsync(
				`ls ${tempDir}/database.sql || true`,
			);
			if (!hasSqlFile.includes("database.sql")) {
				throw new Error("Database file not found after extraction");
			}

			const { stdout: hasFilesystem } = await execAsync(
				`ls -ld ${tempDir}/filesystem || true`,
			);
			if (!hasFilesystem.startsWith("d")) {
				throw new Error("Filesystem backup not found after extraction");
			}

			const { stdout: postgresContainer } = await execAsync(
				`docker ps --filter "name=dokploy-postgres" --filter "status=running" -q | head -n 1`,
			);

			if (!postgresContainer) {
				throw new Error("Dokploy Postgres container not found");
			}

			const postgresContainerId = postgresContainer.trim();

			const containerDump = `/tmp/${basename(tempDir)}.dump`;
			const containerSql = `/tmp/${basename(tempDir)}.sql`;
			const psql = `docker exec ${postgresContainerId} psql -U dokploy -d dokploy -v ON_ERROR_STOP=1 -q`;

			try {
				emit("Copying backup file into container...");
				await execAsync(
					`docker cp ${tempDir}/database.sql ${postgresContainerId}:${containerDump}`,
				);

				// Reads the whole archive, so a damaged one fails before any change.
				emit("Checking database backup...");
				try {
					await execAsync(
						`docker exec ${postgresContainerId} pg_restore --no-owner --no-privileges -f ${containerSql} ${containerDump}`,
					);
				} catch {
					throw new Error("Database file is not a valid backup");
				}

				emit("Disconnecting other users from database...");
				await execAsync(
					`${psql} -c ${quote([TERMINATE_OTHERS_SQL])} > /dev/null`,
				);

				// One transaction in the existing database: a failure leaves the
				// current data. Dropping the database would close the release worker's
				// connection, and Dokploy exits when it loses that.
				emit("Running database restore...");
				await execAsync(
					`${psql} --single-transaction -c ${quote(["SET lock_timeout = '30s'; SET client_min_messages = warning"])} -c ${quote([DOKPLOY_RESET_SQL])} -f ${containerSql} > /dev/null`,
				);
			} finally {
				emit("Cleaning up container temp files...");
				await execAsync(
					`docker exec ${postgresContainerId} rm -f ${containerDump} ${containerSql}`,
				).catch((cleanupError) =>
					console.error("Failed to remove the database dump:", cleanupError),
				);
			}

			// Updates directories in place: running containers mount some of them,
			// and would keep an empty, deleted one if it were recreated.
			emit(`Restoring filesystem to ${BASE_PATH}/...`);
			await execAsync(
				`mkdir -p "${BASE_PATH}" && rsync -a --checksum --delete ${KEPT_PATHS.map(
					(path) => `--filter=${quote([`P ${path}`])}`,
				).join(" ")} "${tempDir}/filesystem/" "${BASE_PATH}/"`,
			);

			// Docker credentials are not part of the backup, restore them from the DB
			emit("Re-authenticating registries...");
			try {
				await reloginAllRegistries(emit);
			} catch (error) {
				emit(
					`Warning: could not re-authenticate registries: ${
						error instanceof Error ? error.message : "unknown error"
					}`,
				);
			}

			emit("Restore completed successfully!");
			restartDokploy(emit);
		} finally {
			// Cleanup
			emit("Cleaning up temporary files...");
			await execAsync(`rm -rf ${tempDir}`);
		}
	} catch (error) {
		console.error(error);
		emit(
			`Error: ${
				error instanceof Error
					? error.message
					: "Error restoring web server backup"
			}`,
		);
		throw error;
	}
};

// A backup of an older version needs the migrations that run at startup.
const restartDokploy = (emit: (log: string) => void) => {
	try {
		assertDokployReloadSupported();
	} catch {
		emit(
			"Restart Dokploy now, through this server's release process, to finish the restore.",
		);
		return;
	}
	emit("Dokploy restarts in a few seconds to finish the restore.");
	setTimeout(() => {
		reloadDockerResource("dokploy").catch((error) =>
			console.error("Failed to restart Dokploy after the restore:", error),
		);
	}, RESTART_DELAY_MS);
};
