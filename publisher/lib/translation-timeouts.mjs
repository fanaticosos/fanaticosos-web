// One deadline for translation, shared by every store, so the publisher and the
// worker can never disagree about when a job is dead.
//
// deploy/systemd/fanaticosos-translation@.service sets RuntimeMaxSec=120min and
// KillMode=control-group. systemd owns the ceiling: it is the only thing that can
// actually stop the work. The publisher's deadline therefore sits *beyond* it, so
// the interface never declares a translation dead while systemd is still
// responsible for it.
//
// On 2026-12-15 these disagreed: the filesystem store used 122 minutes and the
// database store, the one production runs, still used 62. A healthy job that had
// been generating for 62 minutes was marked failed while its worker kept running
// and went on to produce a valid result nothing would accept.
export const WORKER_RUNTIME_CEILING_MS = 120 * 60 * 1000;
export const RUNNING_TRANSLATION_TIMEOUT_MS = WORKER_RUNTIME_CEILING_MS + 2 * 60 * 1000;
