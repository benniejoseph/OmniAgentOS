import type { ExecutionScope } from "@/lib/security/execution-scope";

/**
 * Client briefs (the former Customer Success workspace) were removed, so a
 * processed conversation is never attached to a client. The call stays in the
 * capture pipeline so existing recordings keep reporting `not_requested`.
 */
export async function linkProcessedListenClient(_input: { tenantId: string; actorId: string; recordingId: string;
  executionScope: ExecutionScope }) {
  return { status: "not_requested" as const };
}
