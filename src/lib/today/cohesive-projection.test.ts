import { describe, expect, it } from "vitest";

import { buildCohesiveTodayProjection, DEFAULT_TODAY_SECTIONS } from "@/lib/today/cohesive-projection";
import type { WorkspaceSummary } from "@/lib/workspace/summary";

const NOW = "2026-09-07T10:00:00.000Z";

describe("cohesive Today projection", () => {
  it("orders needs-me evidence from reminders and approvals", () => {
    const projection = buildCohesiveTodayProjection({
      today: todayFixture(),
      workspaceSummary: { status: "ready", value: summaryFixture() },
      usage: { status: "error", detail: "Consumption is temporarily unavailable." },
      generatedAt: NOW,
    });

    expect(projection.agenda.map((item) => item.kind)).toEqual([
      "reminder", "approval",
    ]);
    expect(projection.counts).toMatchObject({
      needsAttention: 2,
      approvals: 1,
      activeAgents: 1,
      activeWork: 2,
      unknownSources: 1,
    });
    expect(projection.projectionSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("marks unavailable and hidden sources explicitly instead of inventing empty knowledge", () => {
    const projection = buildCohesiveTodayProjection({
      today: todayFixture(),
      workspaceSummary: { status: "restricted", detail: "Work visibility is restricted." },
      usage: { status: "hidden", detail: "Hidden in Today preferences." },
      generatedAt: NOW,
    });

    expect(projection.workspaceSummary).toBeNull();
    expect(projection.sources.find((source) => source.source === "approvals")).toMatchObject({
      status: "restricted",
      freshness: "unknown",
    });
    expect(projection.counts.unknownSources).toBe(3);
  });
});

function todayFixture() {
  return {
    generatedAt: NOW,
    items: [{
      id: "today:1", title: "Send review", kind: "reminder" as const,
      priority: "high" as const, status: "open" as const,
      dueAt: "2026-09-07T09:00:00.000Z", completedAt: undefined,
      createdAt: NOW, updatedAt: NOW, reminderState: "overdue" as const,
    }],
    threads: [], memories: [], brief: undefined,
    preferences: {
      briefEnabled: true, briefTime: "08:00", timezone: "UTC",
      reminderLeadMinutes: 30, notificationsEnabled: true,
      quietHoursEnabled: true, quietHoursStart: "22:00", quietHoursEnd: "07:00",
      visibleSections: [...DEFAULT_TODAY_SECTIONS],
    },
    briefLocalDate: "2026-09-07", briefGenerationDue: false, projects: [],
  };
}

function summaryFixture() {
  return {
    tenantId: "tenant:test", generatedAt: NOW,
    sources: {
      runs: { status: "ready" as const, data: [{
        id: "run:1", mode: "research", status: "running", prompt: "Research",
        response: undefined, error: undefined, startedAt: NOW, completedAt: undefined,
        waitingApproval: undefined, agentId: "scout", specialistIds: ["scout"],
      }] },
      workflows: { status: "ready" as const, data: [{
        id: "workflow:1", workflowType: "dynamic", status: "running",
        goal: "Prepare report", currentStep: 1, attempt: 1, maxAttempts: 3,
        approvalRequired: false, createdAt: NOW, updatedAt: NOW,
      }] },
      approvals: { status: "ready" as const, data: [{
        kind: "tool" as const, id: "approval:1", title: "Send message",
        status: "approval_required", riskLevel: 2, requestedBy: "actor:test",
        reason: "External effect", createdAt: NOW,
      }] },
    },
  } as unknown as WorkspaceSummary;
}
