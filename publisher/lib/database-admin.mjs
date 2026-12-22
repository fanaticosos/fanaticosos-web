import { lstat, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

import { createVerifiedBackup, restoreVerifiedBackup, verifyDatabaseFile } from "./database-backup.mjs";
import { closeDatabase, openDatabase } from "./database.mjs";

export const BACKUP_ID = /^db-[0-9]{8}T[0-9]{6}Z$/;

async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export async function initializeDatabase(path) {
  const created = !(await exists(path));
  const database = await openDatabase(path);
  closeDatabase(database);
  return { created, path, ...verifyDatabaseFile(path) };
}

export function databaseStatus(path) {
  return { path, ...verifyDatabaseFile(path) };
}

// What the queue cannot tell you by looking at it.
//
// A directory sitting in the queue proves nothing on its own: the dispatcher
// skips an entry whose job is already done and the directory is sometimes
// left behind, so dispatcher-status found one 69 days old for an article that
// had published fine back in October and called it queued. Only the job's own
// row separates a job nobody came for from a directory nobody swept up.
//
// A lease that has run out is the third case and the one that matters most: a
// row still marked queued or leased whose worker died. It reads as busy and
// is in fact abandoned.
export async function jobStatus(databasePath, jobId) {
  const database = await openDatabase(databasePath);
  try {
    const row = database.prepare(`SELECT id, type, status, attempt, lease_owner, lease_expires_at,
      heartbeat_at, error_code, error_message, created_at, finished_at FROM jobs WHERE id = ?`).get(jobId);
    if (!row) return { jobId, found: false, verdict: "unknown" };
    const leaseExpired = Boolean(row.lease_expires_at) && Date.parse(row.lease_expires_at) < Date.now();
    const waiting = row.status === "queued" || row.status === "retry_wait";
    const verdict = row.status === "completed" || row.status === "failed" || row.status === "cancelled"
      ? "settled"
      : row.status === "leased" && leaseExpired ? "abandoned"
      : waiting ? "waiting" : "running";
    return {
      jobId, found: true, verdict, leaseExpired,
      status: row.status, type: row.type, attempt: row.attempt,
      leaseOwner: row.lease_owner, leaseExpiresAt: row.lease_expires_at,
      heartbeatAt: row.heartbeat_at, errorCode: row.error_code,
      errorMessage: row.error_message, createdAt: row.created_at, finishedAt: row.finished_at,
    };
  } finally {
    closeDatabase(database);
  }
}

export async function backupDatabase(databasePath, backupRoot, backupId) {
  if (!BACKUP_ID.test(backupId)) throw new Error("invalid database backup ID");
  const destinationPath = join(backupRoot, `${backupId}.sqlite`);
  const database = await openDatabase(databasePath);
  try {
    return await createVerifiedBackup(database, destinationPath);
  } finally {
    closeDatabase(database);
  }
}

export async function restoreDatabaseDrill(backupRoot, backupId) {
  if (!BACKUP_ID.test(backupId)) throw new Error("invalid database backup ID");
  const backupPath = join(backupRoot, `${backupId}.sqlite`);
  const drillRoot = await mkdtemp(join(backupRoot, ".restore-drill-"));
  const restoredPath = join(drillRoot, "publisher.sqlite");
  try {
    const restored = await restoreVerifiedBackup(backupPath, restoredPath);
    return { backupPath, integrity: restored.integrity, migrations: restored.migrations };
  } finally {
    await rm(drillRoot, { recursive: true, force: false });
  }
}
