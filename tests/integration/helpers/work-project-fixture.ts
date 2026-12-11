import { createAppServiceCaller } from "@/lib/app-services/contracts";
import { createProjectService } from "@/lib/app-services/projects";
import { executionScopeFromSecurityContext } from "@/lib/security/execution-scope";
import type { SecurityContext } from "@/lib/security/types";

/** Creates one canonical work project for the caller, the same path the product uses. */
export async function createWorkProjectFixture(context: SecurityContext, title: string, key: string): Promise<{ id: string }> {
  const caller = createAppServiceCaller({
    context,
    idempotencyKey: `work-project-fixture:${key}`,
    executionScope: executionScopeFromSecurityContext(context, { purpose: "tests.work_project.create", correlationId: `work-project-fixture:${key}` }),
  });
  const created = await createProjectService(caller, { title, objective: "Synthetic project for isolated integration tests.", status: "active" });
  return { id: created.data.project.id };
}
