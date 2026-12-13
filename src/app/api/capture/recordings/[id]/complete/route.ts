import { z } from "zod";
import { captureExecutionScopeFromSecurityContext } from "@/lib/capture/execution-scope";
import {
  captureMediaProcessingRequestSchema,
  captureRawAudioRetentionSchema,
} from "@/lib/capture/media-contracts";
import { enqueueCaptureMediaProcessingJob } from "@/lib/capture/media-jobs";
import {
  getCaptureMediaHead,
  queueCaptureMediaProcessing,
} from "@/lib/capture/media-store";
import {
  CaptureRecordingError,
  prepareCaptureRecordingMediaProcessing,
} from "@/lib/capture/recordings";
import { withDatabaseRequestScope } from "@/lib/db/client";
import { jsonBodyErrorResponse, parseJsonBody } from "@/lib/http/body";
import { serverErrorResponse } from "@/lib/http/errors";
import { projectOperationJobStatus } from "@/lib/operations/job-queue";
import { authorizeRequest, forbiddenResponse } from "@/lib/security/guard";

export const runtime = "nodejs";
export const POST = withDatabaseRequestScope(POSTHandler);

const privateNoStoreHeaders = { "cache-control": "private, no-store" };
const completeRecordingSchema = z.object({
  languageHints: z.array(
    z.string().trim().min(2).max(35).regex(
      /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/,
    ),
  ).max(12).default([]),
  rawAudioRetention: captureRawAudioRetentionSchema.default({ mode: "retain" }),
}).strict();

async function POSTHandler(
  request: Request,
  route: { params: Promise<{ id: string }> },
) {
  const { id } = await route.params;
  let context;
  try {
    context = await authorizeRequest({
      request,
      action: "write.memory",
      resourceType: "capture_recording",
      resourceId: id,
      metadata: { operation: "process_media" },
    });
  } catch (error) {
    return forbiddenResponse(error);
  }
  let body: unknown;
  try {
    body = await parseJsonBody(request, 100_000);
  } catch (error) {
    return jsonBodyErrorResponse(error);
  }
  if (context.source === "mobile") return Response.json({ error: "Recording processing is not available from the app.", code: "recording_processing_unavailable" }, { status: 400, headers: privateNoStoreHeaders });
  const parsed = completeRecordingSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: "Invalid media processing request.", details: parsed.error.flatten() },
      { status: 400, headers: privateNoStoreHeaders },
    );
  }
  const executionScope = captureExecutionScopeFromSecurityContext(
    context,
    request,
    "capture.recording.media.queue",
  );
  try {
    const recording = await prepareCaptureRecordingMediaProcessing(id, {
      ...context,
      executionScope,
    });
    const processing = captureMediaProcessingRequestSchema.parse({
      schemaVersion: 1,
      recordingId: recording.id,
      languageHints: parsed.data.languageHints.length
        ? parsed.data.languageHints
        : [recording.language],
      rawAudioRetention: parsed.data.rawAudioRetention,
    });
    const existing = await getCaptureMediaHead(recording.id, {
      tenantId: context.tenantId,
      actorId: context.actorId,
    });
    const job = await enqueueCaptureMediaProcessingJob({
      tenantId: context.tenantId,
      actorId: context.actorId,
      recording,
      request: processing,
      executionScope,
    });
    if (
      job.status === "completed" &&
      existing?.processingStatus === "ready" &&
      existing.operationJobId === job.id
    ) {
      return Response.json({
        recording,
        media: existing,
        job: projectOperationJobStatus(job),
      }, { headers: privateNoStoreHeaders });
    }
    const media = await queueCaptureMediaProcessing({
      tenantId: context.tenantId,
      actorId: context.actorId,
      executionScope,
      request: processing,
      operationJobId: job.id,
    });
    return Response.json({
      recording,
      media,
      job: projectOperationJobStatus(job),
    }, {
      status: 202,
      headers: {
        location: `/api/operations/jobs/${job.id}`,
        "retry-after": "2",
        ...privateNoStoreHeaders,
      },
    });
  } catch (error) {
    if (error instanceof CaptureRecordingError) {
      return Response.json(
        { error: error.message, code: error.code },
        { status: error.status, headers: privateNoStoreHeaders },
      );
    }
    return serverErrorResponse(error, {
      message: "Recording processing could not be queued.",
      request,
      headers: privateNoStoreHeaders,
    });
  }
}
