import { mobileNoStoreHeaders } from "@/lib/auth/mobile-http";
import { withDatabaseRequestScope } from "@/lib/db/client";
import { parseJsonBody } from "@/lib/http/body";
import { localComputerClaimRequestSchema } from "@/lib/local-computer/contracts";
import { claimLocalComputerCommand, hasQueuedLocalComputerCommand } from "@/lib/local-computer/store";
import { nativeLocalComputerClaimResponseForClient } from "@/lib/mobile/contracts";
import { authorizeRequest } from "@/lib/security/guard";
import {
  localComputerErrorResponse,
  localComputerInvalidRequest,
} from "@/app/api/mobile/computer-use/http";

export const runtime = "nodejs";
export const POST = withDatabaseRequestScope(POSTHandler);

async function POSTHandler(request: Request) {
  let body: unknown;
  try {
    body = await parseJsonBody(request, 1_024);
  } catch {
    return localComputerInvalidRequest(
      "The local Computer Use claim request is invalid.",
    );
  }
  const parsed = localComputerClaimRequestSchema.safeParse(body);
  if (!parsed.success) {
    return localComputerInvalidRequest(
      "The local Computer Use claim request is invalid.",
    );
  }
  try {
    const context = await authorizeRequest({
      request,
      action: "execute.tool",
      resourceType: "local_computer_command",
      nativeMutationCapability: "computer.use.command.claim",
    });
    const deadline = Date.now() + (parsed.data.waitSeconds || 0) * 1_000;
    let queuedButDeclined: boolean = false;
    for (;;) {
      const claimed = nativeLocalComputerClaimResponseForClient(
        await claimLocalComputerCommand(context),
        context.native?.clientContractVersion || 0,
      );
      if (claimed.command || Date.now() >= deadline || request.signal.aborted) {
        return Response.json(claimed, { headers: mobileNoStoreHeaders });
      }
      // While the device's run is active, look for a new command every 150 ms
      // with a cheap query; an idle device keeps the old 1.25 s cadence.
      // the full claim
      // (which also sweeps expired results) runs when one is queued or every
      // 1.25 s. A queued command the full claim just declined is not re-probed
      // until the next sweep, so an unclaimable row cannot cause a busy loop.
      const sweepAt = Date.now() + 1_250;
      const probe: boolean = !queuedButDeclined && claimed.pollAfterMs <= 150;
      const interval = probe ? 150 : 1_250;
      let wake: boolean = false;
      while (!wake && Date.now() < Math.min(deadline, sweepAt) && !request.signal.aborted) {
        await waitForCommand(Math.min(interval, Math.max(0, deadline - Date.now())));
        wake = probe && await hasQueuedLocalComputerCommand(context);
      }
      queuedButDeclined = wake;
    }
  } catch (error) {
    return localComputerErrorResponse(error);
  }
}

function waitForCommand(milliseconds: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}
