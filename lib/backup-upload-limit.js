'use strict';

// The single shared maximum size (bytes) a backup archive may occupy at the point it is handed
// off between stages. This one constant is the frozen 512 MiB upload/archive limit documented in
// docs/backup-restore-semantics.md, and it is deliberately the SAME value the restore upload
// (in-memory preview/apply) and the disk-backed restore job queue already enforce, plus the new
// selective-v2 export's post-write archive cap.
//
// It lives in this neutral, dependency-free module so every producer/consumer imports the exact
// same literal instead of re-declaring `512 * 1024 * 1024` in four places that could silently
// drift apart. Keep this file free of requires: it must stay importable from lib/*, lib/services/*,
// and routes/* without creating a layer cycle.

const MAX_BACKUP_UPLOAD_BYTES = 512 * 1024 * 1024; // 512 MiB

module.exports = { MAX_BACKUP_UPLOAD_BYTES };
