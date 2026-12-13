import { beforeEach, describe, expect, it, vi } from "vitest";

const routeMocks = vi.hoisted(() => {
  class CaptureRecordingError extends Error {
    constructor(
      message: string,
      readonly status: 400 | 404 | 409 | 410 | 413 = 400,
      readonly code = "capture_recording_error",
    ) {
      super(message);
      this.name = "CaptureRecordingError";
    }
  }
  return {
    CaptureRecordingError,
    authorizeRequest: vi.fn(),
    captureExecutionScopeFromSecurityContext: vi.fn(),
    prepareCaptureRecordingMediaProcessing: vi.fn(),
    enqueueCaptureMediaProcessingJob: vi.fn(),
    getCaptureMediaHead: vi.fn(),
    queueCaptureMediaProcessing: vi.fn(),
    projectOperationJobStatus: vi.fn(),
  };
});

vi.mock("@/lib/db/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/client")>()),
  withDatabaseRequestScope:
    (handler: (...args: never[]) => Promise<Response>) => handler,
}));
vi.mock("@/lib/security/guard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/security/guard")>()),
  authorizeRequest: routeMocks.authorizeRequest,
}));
vi.mock("@/lib/capture/execution-scope", () => ({
  captureExecutionScopeFromSecurityContext:
    routeMocks.captureExecutionScopeFromSecurityContext,
}));
vi.mock("@/lib/capture/recordings", () => ({
  CaptureRecordingError: routeMocks.CaptureRecordingError,
  prepareCaptureRecordingMediaProcessing:
    routeMocks.prepareCaptureRecordingMediaProcessing,
}));
vi.mock("@/lib/capture/media-jobs", () => ({
  enqueueCaptureMediaProcessingJob:
    routeMocks.enqueueCaptureMediaProcessingJob,
}));
vi.mock("@/lib/capture/media-store", () => ({
  getCaptureMediaHead: routeMocks.getCaptureMediaHead,
  queueCaptureMediaProcessing: routeMocks.queueCaptureMediaProcessing,
}));
vi.mock("@/lib/operations/job-queue", () => ({
  projectOperationJobStatus: routeMocks.projectOperationJobStatus,
}));

import { POST } from "@/app/api/capture/recordings/[id]/complete/route";

const context = {
  tenantId: "tenant-a",
  actorId: "owner@example.test",
  role: "admin" as const,
  source: "session" as const,
};
const executionScope = { version: 1, purpose: "capture.recording.media.queue" };
const recording = {
  id: "recording-a",
  tenantId: context.tenantId,
  actorId: context.actorId,
  title: "Customer conversation",
  status: "processing",
  language: "en-US",
  tags: ["customer"],
  startedAt: "2026-09-06T10:00:00.000Z",
  completedAt: "2026-09-06T10:00:03.000Z",
  durationMs: 3_000,
  byteCount: 24,
  segmentCount: 1,
  transcript: "",
  source: "capture:recording:recording-a",
  metadata: {},
  createdAt: "2026-09-06T10:00:00.000Z",
  updatedAt: "2026-09-06T10:00:03.000Z",
  segments: [{
    id: "segment-a",
    segmentIndex: 0,
    durationMs: 3_000,
    transcript: "",
    transcriptionStatus: "pending" as const,
    audioSha256: "a".repeat(64),
    byteCount: 24,
  }],
};

beforeEach(() => {
  vi.clearAllMocks();
  routeMocks.authorizeRequest.mockResolvedValue(context);
  routeMocks.captureExecutionScopeFromSecurityContext.mockReturnValue(executionScope);
  routeMocks.prepareCaptureRecordingMediaProcessing.mockResolvedValue(recording);
  routeMocks.getCaptureMediaHead.mockResolvedValue(undefined);
  routeMocks.enqueueCaptureMediaProcessingJob.mockResolvedValue({
    id: "media-job-a",
    status: "queued",
  });
  routeMocks.queueCaptureMediaProcessing.mockResolvedValue({
    recordingId: recording.id,
    processingStatus: "queued",
    operationJobId: "media-job-a",
  });
  routeMocks.projectOperationJobStatus.mockReturnValue({
    id: "media-job-a",
    status: "queued",
  });
});

describe("capture recording media completion", () => {
  it("queues resumable processing without waiting for a segment transcript", async () => {
    const response = await POST(
      new Request("http://localhost/api/capture/recordings/recording-a/complete", {
        method: "POST",
      }),
      { params: Promise.resolve({ id: recording.id }) },
    );

    expect(response.status).toBe(202);
    expect(response.headers.get("location")).toBe(
      "/api/operations/jobs/media-job-a",
    );
    expect(routeMocks.enqueueCaptureMediaProcessingJob).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: context.tenantId,
        actorId: context.actorId,
        recording,
        request: expect.objectContaining({
          recordingId: recording.id,
          languageHints: ["en-US"],
          rawAudioRetention: { mode: "retain" },
        }),
      }),
    );
    await expect(response.json()).resolves.toMatchObject({
      media: { processingStatus: "queued" },
      job: { id: "media-job-a", status: "queued" },
    });
  });



  it("does not process recordings for the mobile app", async () => {
    routeMocks.authorizeRequest.mockResolvedValue({ ...context, source: "mobile" });
    const response = await POST(
      new Request("http://localhost/api/capture/recordings/recording-a/complete", { method: "POST" }),
      { params: Promise.resolve({ id: recording.id }) },
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: "recording_processing_unavailable" });
    expect(routeMocks.prepareCaptureRecordingMediaProcessing).not.toHaveBeenCalled();
  });

  it("refuses the removed meeting fields", async () => {
    const response = await POST(
      new Request("http://localhost/api/capture/recordings/recording-a/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ meetingId: "meeting:11111111-1111-4111-8111-111111111111" }),
      }),
      { params: Promise.resolve({ id: recording.id }) },
    );

    expect(response.status).toBe(400);
    expect(routeMocks.prepareCaptureRecordingMediaProcessing).not.toHaveBeenCalled();
  });
});
