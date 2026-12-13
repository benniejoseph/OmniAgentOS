import { after } from "next/server";
import { resolveCapability, searchCapabilities } from "@/lib/capabilities/catalog";
import { loadSharedSettingsStorageSnapshot } from "@/lib/capabilities/settings-cache";
import {
  loadSettingsStorageSnapshot,
  type SettingsStorageSnapshot,
} from "@/lib/capabilities/settings-snapshot";
import {
  ANTHROPIC_FAST_MODEL,
  ANTHROPIC_REASONING_MODEL,
  COMPUTER_USE_MODEL,
  GEMINI_FAST_MODEL,
  GEMINI_IMAGE_MODEL,
  GEMINI_VIDEO_MODEL,
  hasAnthropicKey,
  hasGeminiKey,
  hasGoogleMediaKey,
  hasOpenAIKey,
  geminiReasoningModel,
  isGeminiOnlyDeployment,
} from "@/lib/config";
import { getOpenApiConnectorStats } from "@/lib/connectors/openapi-store";
import { getMcpConnectorStats } from "@/lib/connectors/store";
import { actorScopedCache } from "@/lib/db/actor-scoped-cache";
import {
  getStorageBackend,
  getVectorStoreStatus,
  hasDatabaseUrl,
  withDatabaseRequestScope,
} from "@/lib/db/client";
import { getAlertDeliveryStats } from "@/lib/diagnostics/alerts";
import { getHealthStats } from "@/lib/diagnostics/health";
import { getIncidentStats } from "@/lib/diagnostics/incidents";
import { getEvalStats } from "@/lib/evaluations/store";
import { getMemoryGraphStats } from "@/lib/memory/graph";
import { getMemoryStats } from "@/lib/memory/store";
import { getObservabilitySloSnapshot } from "@/lib/observability/slo-monitor";
import { getObservabilityStats } from "@/lib/observability/store";
import { getCapabilityRegistry } from "@/lib/orchestration/registry";
import { getOperationJobStats } from "@/lib/operations/job-queue";
import { getContextEngineStats } from "@/lib/rag/context-engine";
import { getKnowledgeStats } from "@/lib/rag/store";
import { getRunStats } from "@/lib/runs/store";
import { getSecurityStats } from "@/lib/security/audit-store";
import { canPerform, requirePermission, resolveSecurityContext, rbacRules, secretVaultPolicy, securityErrorResponse } from "@/lib/security/context";
import { resolveSpecializedRuntime } from "@/lib/settings/specialized-runtime";
import { getToolExecutionStats } from "@/lib/tools/audit-store";
import { getWorkflowPlanNodeExecutionStats } from "@/lib/workflows/executor";
import { getWorkflowPlanStats } from "@/lib/workflows/planner";
import { getWorkflowStats } from "@/lib/workflows/store";
import { getWorkflowTriggerStats } from "@/lib/workflows/triggers";

export const runtime = "nodejs";
export const maxDuration = 30;
export const GET = withDatabaseRequestScope(GETHandler);

// The snapshot carries the actor's own runs, so it is cached per actor scope.
const loadCachedFullCapabilities = actorScopedCache(
  loadFullCapabilities,
  ["full-capabilities-v2"],
  { revalidate: 15 },
);

async function GETHandler(request: Request) {
  let securityContext;
  try {
    securityContext = await resolveSecurityContext(request);
    requirePermission(securityContext, "read");
  } catch (error) {
    return securityErrorResponse(error);
  }
  const canReadSecurity = canPerform(securityContext.role, "read.security");
  const searchParams = new URL(request.url).searchParams;
  const view = searchParams.get("view");

  if (view === "catalog") {
    return capabilityCatalogResponse(searchParams, securityContext.tenantId);
  }

  if (view === "settings") {
    let cacheFill: ReturnType<typeof loadSharedSettingsStorageSnapshot> | undefined;
    const snapshot = await loadSettingsStorageSnapshot(
      securityContext.tenantId,
      {
        loader: (tenantId) => {
          cacheFill = loadSharedSettingsStorageSnapshot(tenantId);
          return cacheFill;
        },
      },
    );
    if (snapshot.storageSnapshot.status === "degraded" && cacheFill) {
      // The fast response remains bounded while waitUntil keeps the shared
      // cache fill alive after Vercel sends it. A later request, even on a
      // different function instance, can then reuse the ready snapshot.
      after(async () => {
        try {
          await cacheFill;
        } catch {
          console.warn(JSON.stringify({
            level: "warn",
            event: "capabilities.settings_storage_cache_fill_failed",
          }));
        }
      });
    }
    const imageRuntime = await resolveSpecializedRuntime({
      tenantId: securityContext.tenantId,
      actorId: securityContext.actorId,
      scope: "image_generation",
      requiredCapability: "image",
      deploymentProvider: "google",
      deploymentModel: GEMINI_IMAGE_MODEL,
      deploymentConfigured: hasGeminiKey(),
    });
    const videoRuntime = await resolveSpecializedRuntime({
      tenantId: securityContext.tenantId,
      actorId: securityContext.actorId,
      scope: "video_generation",
      requiredCapability: "video",
      deploymentProvider: "google",
      deploymentModel: GEMINI_VIDEO_MODEL,
      deploymentConfigured: hasGeminiKey(),
    });
    const computerUseRuntime = await resolveSpecializedRuntime({
      tenantId: securityContext.tenantId,
      actorId: securityContext.actorId,
      scope: "computer_use",
      requiredCapability: "computer_use",
      ...(isGeminiOnlyDeployment()
        ? { deploymentProvider: "google" as const, deploymentModel: geminiReasoningModel(), deploymentConfigured: hasGeminiKey() }
        : { deploymentProvider: "openai" as const, deploymentModel: COMPUTER_USE_MODEL, deploymentConfigured: hasOpenAIKey() }),
    });
    const capabilities = settingsCapabilities(snapshot);
    return Response.json(
      {
        ...capabilities,
        geminiConfigured:
          imageRuntime.configured && imageRuntime.provider === "google",
        googleModels: {
          ...capabilities.googleModels,
          image: imageRuntime.model,
        },
        imageGenerationRoute: {
          provider: imageRuntime.provider,
          model: imageRuntime.model,
          source: imageRuntime.source,
          configured: imageRuntime.configured,
        },
        videoGenerationRoute: {
          provider: videoRuntime.provider,
          model: videoRuntime.model,
          source: videoRuntime.source,
          configured: videoRuntime.configured,
        },
        computerUseRoute: {
          provider: computerUseRuntime.provider,
          model: computerUseRuntime.model,
          source: computerUseRuntime.source,
          configured: computerUseRuntime.configured,
          runtime: "installed_macos_app",
          target: "local_macos",
          authority: "explicit_selection_required",
        },
        storageSnapshot: snapshot.storageSnapshot,
      },
      { headers: { "cache-control": "private, no-store" } },
    );
  }

  const snapshot = await loadCachedFullCapabilities(
    securityContext.tenantId,
    canReadSecurity,
  );

  return Response.json({
    ...snapshot,
    security: {
      ...snapshot.security,
      context: securityContext,
    },
  }, { headers: { "cache-control": "private, no-store" } });
}

async function capabilityCatalogResponse(
  searchParams: URLSearchParams,
  tenantId: string,
) {
  const allowlist = parseCapabilityAllowlist(searchParams);
  const id = searchParams.get("id")?.trim();

  if (id) {
    const capability = await resolveCapability({ tenantId, id, allowlist });
    if (!capability) {
      return Response.json(
        { error: "Capability not found" },
        { status: 404, headers: privateNoStoreHeaders() },
      );
    }
    return Response.json(
      { capability },
      { headers: privateNoStoreHeaders() },
    );
  }

  const limitValue = searchParams.get("limit");
  const limit = limitValue === null ? undefined : Number(limitValue);
  const result = await searchCapabilities({
    tenantId,
    query: searchParams.get("q") || searchParams.get("query") || undefined,
    limit,
    allowlist,
  });
  return Response.json(result, { headers: privateNoStoreHeaders() });
}

function parseCapabilityAllowlist(searchParams: URLSearchParams) {
  const values = [
    ...searchParams.getAll("allow"),
    ...searchParams.getAll("allowlist"),
  ];
  if (!values.length) {
    return undefined;
  }
  return values.flatMap((value) => value.split(","));
}

function privateNoStoreHeaders() {
  return { "cache-control": "private, no-store" };
}

type SettingsCapabilityInput =
  | Pick<SettingsStorageSnapshot, "vectorStore" | "memory" | "knowledge">
  | {
      vectorStore: Awaited<ReturnType<typeof getVectorStoreStatus>>;
      memory: Awaited<ReturnType<typeof getMemoryStats>>;
      knowledge: Awaited<ReturnType<typeof getKnowledgeStats>>;
    };

function settingsCapabilities({
  vectorStore,
  memory,
  knowledge,
}: SettingsCapabilityInput) {
  return {
    openaiConfigured: hasOpenAIKey(),
    geminiConfigured: hasGeminiKey(),
    anthropicConfigured: hasAnthropicKey(),
    googleMediaConfigured: hasGoogleMediaKey(),
    googleModels: { fast: GEMINI_FAST_MODEL, image: GEMINI_IMAGE_MODEL },
    anthropicModels: {
      fast: ANTHROPIC_FAST_MODEL,
      reasoning: ANTHROPIC_REASONING_MODEL,
    },
    liveWebSearchConfigured: hasOpenAIKey() || (isGeminiOnlyDeployment() && hasGeminiKey()),
    databaseConfigured: hasDatabaseUrl(),
    storageBackend: getStorageBackend(),
    vectorStore,
    memory,
    knowledge,
  };
}

async function loadFullCapabilities(
  tenantId: string,
  canReadSecurity: boolean,
) {
  const [
    vectorStore,
    memory,
    memoryGraph,
    knowledge,
    contextEngine,
    runs,
    toolExecutions,
    mcpConnectors,
    openApiConnectors,
    workflows,
    workflowPlans,
    workflowPlanExecutions,
    workflowTriggers,
    operationJobs,
    health,
    incidents,
    alerts,
    observability,
    observabilitySlo,
    evaluations,
    securityStats,
  ] = await Promise.all([
    getVectorStoreStatus(),
    getMemoryStats({ tenantId }),
    getMemoryGraphStats({ tenantId }),
    getKnowledgeStats({ tenantId }),
    getContextEngineStats({ tenantId }),
    getRunStats({ tenantId }),
    getToolExecutionStats({ tenantId }),
    getMcpConnectorStats({ tenantId }),
    getOpenApiConnectorStats({ tenantId }),
    getWorkflowStats({ tenantId }),
    getWorkflowPlanStats({ tenantId }),
    getWorkflowPlanNodeExecutionStats({ tenantId }),
    getWorkflowTriggerStats({ tenantId }),
    getOperationJobStats({ tenantId }),
    getHealthStats({ tenantId }),
    getIncidentStats({ tenantId }),
    getAlertDeliveryStats({ tenantId }),
    getObservabilityStats({ tenantId }),
    getObservabilitySloSnapshot({ tenantId }),
    getEvalStats({ tenantId }),
    canReadSecurity ? getSecurityStats(tenantId) : Promise.resolve(undefined),
  ]);

  return {
    ...settingsCapabilities({ vectorStore, memory, knowledge }),
    memoryGraph,
    contextEngine,
    runs,
    toolExecutions,
    mcpConnectors,
    openApiConnectors,
    workflows,
    workflowPlans,
    workflowPlanExecutions,
    workflowTriggers,
    operationJobs,
    health,
    incidents,
    alerts,
    observability,
    observabilitySlo,
    evaluations,
    security: {
      stats: securityStats,
      policy: {
        rbacRules,
        secretVault: secretVaultPolicy(),
      },
    },
    registry: getCapabilityRegistry(),
  };
}
