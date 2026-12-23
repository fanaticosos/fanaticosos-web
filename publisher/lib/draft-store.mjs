import {
  createDatabaseDraft,
  listDatabaseDrafts,
  readDatabaseDraft,
  updateDatabaseDraft, archiveDatabaseDraft, restoreDatabaseDraft, listArchivedDatabaseDrafts } from "./database-drafts.mjs";

export function draftStore(database) {
  return {
    list: async () => listDatabaseDrafts(database),
    read: async (articleId) => readDatabaseDraft(database, articleId),
    create: async (ownerFields) => createDatabaseDraft(database, ownerFields),
    update: async (articleId, expectedRevision, ownerFields) => (
      updateDatabaseDraft(database, articleId, expectedRevision, ownerFields)
    ),
    archive: async (articleId) => archiveDatabaseDraft(database, articleId),
    restore: async (articleId) => restoreDatabaseDraft(database, articleId),
    archived: async () => listArchivedDatabaseDrafts(database),
  };
}

// Compatibility for the protected end-to-end and restart-recovery tests. This
// is an alias to the only draft-store implementation, not a second store.
export const databaseDraftStore = draftStore;
