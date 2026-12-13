import { createAppServiceCaller } from "@/lib/app-services/contracts";
import { showProjectService } from "@/lib/app-services/projects";
import { withDatabaseRequestScope } from "@/lib/db/client";
import { authorizeRequest, forbiddenResponse } from "@/lib/security/guard";

export const runtime = "nodejs";
export const GET = withDatabaseRequestScope(GETHandler);

const privateNoStoreHeaders = { "cache-control": "private, no-store" };

async function GETHandler(request: Request, route: { params: Promise<{ id: string }> }) {
  const { id } = await route.params;
  let context;
  try {
    context = await authorizeRequest({
      request,
      action: "read",
      resourceType: "project",
      resourceId: id,
    });
  } catch (error) {
    return forbiddenResponse(error);
  }
  const result = await showProjectService(createAppServiceCaller({ context }), { projectId: id, taskLimit: 200, artifactLimit: 200 });
  const project = result.data.project;
  if (!project) {
    return Response.json(
      { error: "Project not found." },
      { status: 404, headers: privateNoStoreHeaders },
    );
  }
  return Response.json({ project, serviceReceipt: result.receipt }, {
    headers: privateNoStoreHeaders,
  });
}
