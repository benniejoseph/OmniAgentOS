import { after } from "next/server";

import { requestWorkDeadline } from "@/lib/observability/request-timing";
import { processBackgroundOperationQueue } from "@/lib/operations/background-jobs";

/**
 * Starts the queue work this request just created once its response is sent,
 * instead of leaving it for the next scheduled tick. With no always-on worker
 * the scheduled tick can be a day away, so a saved note or file would wait that
 * long to be indexed. Work the deadline cuts short stays queued: its lease
 * expires and the next tick or drain picks it up again.
 */
export function scheduleBackgroundOperationDrain(
  tenantId: string,
  options: { limit?: number; routeMaxDurationSeconds?: number } = {},
) {
  const deadlineAt = requestWorkDeadline(options.routeMaxDurationSeconds);
  after(async () => {
    const timeBudgetMs = deadlineAt - Date.now();
    if (timeBudgetMs < 5_000) return;
    try {
      await processBackgroundOperationQueue({
        tenantId,
        limit: options.limit ?? 2,
        timeBudgetMs,
      });
    } catch (error) {
      console.warn(
        "Background queue drain failed.",
        error instanceof Error ? error.message : error,
      );
    }
  });
}
