import type { Config } from "../config/index.js";
import { billingCloseJob } from "../modules/billing/index.js";
import { guardPruneJob } from "../modules/guard/index.js";
import { feedbackSweepJob } from "../modules/intent/index.js";
import { modesApplyJob, refreshAllPermissionsJob } from "../modules/modes/index.js";
import { metricsRollupJob } from "../modules/pilot/index.js";
import type { JobQueue } from "../queue/queue.js";

/**
 * The worker owns the cron schedules (D23). Switching a cron off (`off`) removes an existing
 * schedule, so a changed environment value takes effect at the next start.
 */
export async function applyCronSchedules(
  queue: Pick<JobQueue, "schedule" | "unschedule">,
  config: Pick<
    Config,
    | "feedbackPollCron"
    | "metricsRollupCron"
    | "modeApplyCron"
    | "permissionsRefreshCron"
    | "guardPruneCron"
    | "billing"
    | "billingCloseCron"
  >,
): Promise<void> {
  if (config.feedbackPollCron) await queue.schedule(feedbackSweepJob, config.feedbackPollCron, {});
  else await queue.unschedule(feedbackSweepJob);
  if (config.metricsRollupCron) {
    await queue.schedule(metricsRollupJob, config.metricsRollupCron, {});
  } else {
    await queue.unschedule(metricsRollupJob);
  }
  if (config.modeApplyCron) await queue.schedule(modesApplyJob, config.modeApplyCron, {});
  else await queue.unschedule(modesApplyJob);
  if (config.permissionsRefreshCron) {
    await queue.schedule(refreshAllPermissionsJob, config.permissionsRefreshCron, {});
  } else {
    await queue.unschedule(refreshAllPermissionsJob);
  }
  // Phase 1 step 4 (D15). With GRAFT_GUARD_DETECTION=off the job itself does nothing.
  if (config.guardPruneCron) await queue.schedule(guardPruneJob, config.guardPruneCron, {});
  else await queue.unschedule(guardPruneJob);
  // Team chargeback is opt-in: with GRAFT_BILLING=off no month is ever closed.
  if (config.billing && config.billingCloseCron) {
    await queue.schedule(billingCloseJob, config.billingCloseCron, {});
  } else {
    await queue.unschedule(billingCloseJob);
  }
}
