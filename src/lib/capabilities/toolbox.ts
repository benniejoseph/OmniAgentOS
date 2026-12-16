import { createHash } from "node:crypto";
import {
  getMcpGovernedTool,
  getOpenApiGovernedTool,
} from "@/lib/connectors/governed-tools";
import { searchCapabilities } from "@/lib/capabilities/catalog";
import {
  CAPABILITY_MAX_QUERY_LENGTH,
  type CapabilityDescriptor,
  type CapabilitySearchInput,
  type CapabilitySearchResult,
  type CapabilitySource,
} from "@/lib/capabilities/types";
import { getGovernedTools } from "@/lib/tools/registry";
import { conversationControlToolPreferences } from "@/lib/capabilities/conversation-controls";
import type { ToolDefinition } from "@/lib/tools/types";
import type { AgentMode } from "@/lib/orchestration/modes";
import {
  extractExplicitDynamicDelegationReadToolIds,
  hasExplicitDynamicDelegationIntent,
  hasExplicitNoDelegationIntent,
} from "@/lib/delegation/runtime-policy";

export const AGENT_EXTERNAL_TOOL_DEFAULT_LIMIT = 6;
export const AGENT_EXTERNAL_TOOL_ALLOWLIST_LIMIT = 12;
export const AGENT_MODEL_TOOL_LIMIT = 32;
export const AGENT_TOOL_SCHEMA_MAX_BYTES = 16 * 1024;
export const AGENT_TOOL_SCHEMA_RUN_MAX_BYTES = 64 * 1024;

const AGENT_EXTERNAL_RESOLVER_RESERVE = 2;
/** Tools offered on a turn with nothing to rank by, such as "hi" or "thanks". */
export const CONVERSATIONAL_CORE_TOOL_IDS: ReadonlySet<string> = new Set([
  "app.capabilities.inspect",
  "web.search",
  "web.read",
  "memory.search",
  "knowledge.search",
]);
// Coding needs a complete inspect/edit/check/checkpoint path even when a short
// follow-up or connector matches crowd the query ranking. These are priorities
// within the eligible set, never grants or exemptions from schema/tool budgets.
const codingToolPriorities = [
  "app.projects.builder.show", "app.projects.builder.tree",
  "app.projects.builder.file.read", "app.projects.builder.framework-doc.read",
  "app.projects.builder.file.edit", "app.projects.builder.command.run",
  "app.projects.builder.checkpoint.create", "app.projects.builder.search",
  "app.projects.builder.file.update", "app.projects.builder.file.delete",
  "app.projects.builder.create",
];
const resolverOperationPattern =
  /(?:^|[^a-z0-9])(?:search|list|get|find|lookup|read)(?:[^a-z0-9]|$)/i;
const actionOperationPattern =
  /(?:^|[^a-z0-9])(?:run|trigger|dispatch|execute|start|rerun|create|add|update|edit|delete|remove|send|post|publish|deploy|release|cancel|merge|close|upload|write|set|navigate|open|visit|browse)(?:[^a-z0-9]|$)/i;

// Compact project inventories point to this reader for canonical task details.
// Bundle only definitions already admitted by the caller's eligibility filter;
// an explicit policy may still allow inventory without detailed task access.
const nativeReadDependencies: Readonly<Record<string, readonly string[]>> = {
  "app.projects.show": ["app.work_items.show"],
  "app.agents.delegate": ["app.agents.tasks.show", "app.agents.tasks.list"],
  "app.workflows.signal": ["app.workflows.show"],
};

// A durable research job validates these exact tools in the originating run's
// harness. Admit the wrapper and its prerequisites together, or leave the direct
// tools available on their own. Dependencies never expand the eligible set.
const requiredNativeDependencies: Readonly<Record<string, readonly string[]>> = {
  "app.research.start": ["web.search", "web.read"],
};

/** Reapply after policy filters as well as initial admission: removing a required
 * tool must also remove wrappers which can no longer execute. */
export function hasRequiredNativeToolDependencies(
  toolId: string,
  admittedToolIds: Pick<ReadonlySet<string>, "has">,
) {
  return (requiredNativeDependencies[toolId] || []).every(id => admittedToolIds.has(id));
}

type ProgressiveToolboxDependencies = {
  listNative: () => readonly ToolDefinition[];
  search: (input: CapabilitySearchInput) => Promise<CapabilitySearchResult>;
  resolveMcp: (id: string, tenantId?: string) => Promise<ToolDefinition | null>;
  resolveOpenApi: (id: string, tenantId?: string) => Promise<ToolDefinition | null>;
};

const defaultDependencies: ProgressiveToolboxDependencies = {
  listNative: getGovernedTools,
  search: searchCapabilities,
  resolveMcp: (id, tenantId) => getMcpGovernedTool(id, { tenantId }),
  resolveOpenApi: (id, tenantId) => getOpenApiGovernedTool(id, { tenantId }),
};

export type ProgressiveAgentToolboxInput = {
  tenantId?: string;
  /** Accepted server run mode, retained on approval continuation. */
  mode?: AgentMode;
  excludeToolIds?: readonly string[];
  query?: string;
  preferredToolIds?: readonly string[];
  /** Server-admitted native controls to reserve before query ranking. This is
   * priority only: exclusions, profile allowlists and schema budgets still apply. */
  priorityNativeToolIds?: readonly string[];
  /** Server-resolved source readers to prioritize inside the existing eligibility filter. */
  requiredReadToolIds?: readonly string[];
  /** Set only by the identity-bound root Atlas runtime, never by a tool query. */
  autonomousDelegation?: boolean;
};

export type ToolSchemaBudgetResult = {
  definitions: ToolDefinition[];
  omittedToolIds: string[];
  schemaBytes: number;
};

/**
 * Composes a bounded discovery query while preserving authority-bearing
 * request clauses for native ranking. External discovery is compacted separately.
 */
export function composeCapabilitySearchQuery(
  ...segments: readonly (string | undefined)[]
) {
  return segments
    .filter(Boolean)
    .join(" ")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 64_000);
}

/**
 * Keeps discovery cheap: connector search returns metadata only, then at most
 * six relevant (or twelve explicitly allowlisted) contracts are hydrated.
 * Action matches may reserve two of those slots for safe same-connector
 * resolver operations, so the model can identify a natural-language target.
 */
export async function loadProgressiveAgentTools(
  input: ProgressiveAgentToolboxInput,
  dependencies: ProgressiveToolboxDependencies = defaultDependencies,
): Promise<ToolSchemaBudgetResult> {
  const excluded = new Set(input.excludeToolIds || []);
  const hasExplicitAllowlist = input.preferredToolIds !== undefined;
  const preferred = new Set(input.preferredToolIds || []);
  const nativeDefinitions = dependencies.listNative().filter(
    (tool) =>
      tool.status === "active" &&
      tool.riskLevel < 3 &&
      !excluded.has(tool.id) &&
      (
        tool.id !== "app.agents.delegate" ||
        !hasExplicitNoDelegationIntent(input.query || "") && (
          input.autonomousDelegation === true ||
          hasExplicitDynamicDelegationIntent(input.query || "")
        )
      ) &&
      (!hasExplicitAllowlist || preferred.has(tool.id)),
  );

  const externalAllowlist = hasExplicitAllowlist
    ? [...preferred].filter(isExternalCapabilityId)
    : undefined;
  const externalLimit = hasExplicitAllowlist
    ? AGENT_EXTERNAL_TOOL_ALLOWLIST_LIMIT
    : AGENT_EXTERNAL_TOOL_DEFAULT_LIMIT;
  let descriptors: CapabilityDescriptor[] = [];

  if (!hasExplicitAllowlist || externalAllowlist?.length) {
    const searchInput = {
      tenantId: input.tenantId || "default",
      query: input.query?.slice(0, CAPABILITY_MAX_QUERY_LENGTH),
      // The catalog still returns only compact metadata. Asking for its public
      // maximum lets semantic scoring see the full bounded candidate window
      // before just six contracts are hydrated.
      limit: 50,
      allowlist: externalAllowlist,
      sources: ["mcp", "openapi"],
    } satisfies CapabilitySearchInput;
    let capabilities = await searchExternalMetadata(searchInput, dependencies.search);
    if (
      hasExplicitAllowlist &&
      input.query?.trim() &&
      capabilities.length === 0
    ) {
      capabilities = await searchExternalMetadata(
        { ...searchInput, query: undefined },
        dependencies.search,
      );
    }

    const eligibleCapabilities = capabilities
      .filter(
        (capability) =>
          isEligibleExternalCapability(capability, excluded),
      );

    if (hasExplicitAllowlist) {
      descriptors = eligibleCapabilities.slice(0, externalLimit);
    } else {
      const actionConnectorKeys = relevantActionConnectorKeys(eligibleCapabilities);
      let resolverCandidates = resolverCapabilitiesForConnectors(
        eligibleCapabilities,
        actionConnectorKeys,
      );

      if (
        actionConnectorKeys.length > 0 &&
        resolverCandidates.length < resolverReserve(externalLimit)
      ) {
        const resolverQuery = buildResolverDiscoveryQuery(actionConnectorKeys);
        if (resolverQuery) {
          const supplemental = await searchExternalMetadata(
            {
              tenantId: input.tenantId || "default",
              query: resolverQuery,
              limit: 50,
              sources: connectorSources(actionConnectorKeys),
            },
            dependencies.search,
          );
          resolverCandidates = deduplicateDescriptors([
            ...resolverCandidates,
            ...resolverCapabilitiesForConnectors(
              supplemental.filter(
                (capability) =>
                  isExternalCapabilityId(capability.id) &&
                  capability.riskLevel < 3 &&
                  !excluded.has(capability.id),
              ),
              actionConnectorKeys,
            ),
          ]);
        }
      }

      descriptors = selectResolverAwareDescriptors(
        eligibleCapabilities,
        resolverCandidates,
        actionConnectorKeys,
        externalLimit,
      );
    }
  }

  const hydrated = await Promise.all(
    descriptors.map(async (descriptor) => {
      try {
        return descriptor.source === "mcp"
          ? await dependencies.resolveMcp(descriptor.id, input.tenantId)
          : await dependencies.resolveOpenApi(descriptor.id, input.tenantId);
      } catch {
        return null;
      }
    }),
  );
  const externalDefinitions = hydrated.filter(
    (tool): tool is ToolDefinition =>
      Boolean(
        tool &&
        tool.status === "active" &&
        tool.riskLevel < 3 &&
        !excluded.has(tool.id) &&
        (!hasExplicitAllowlist || preferred.has(tool.id)),
      ),
  );

  const nativePriorities = [
    ...(input.priorityNativeToolIds || []),
    ...(input.mode === "coding" ? codingToolPriorities : []),
    ...(input.preferredToolIds || []),
    ...(input.autonomousDelegation ? ["app.agents.delegate"] : []),
  ];
  const selectedNativeDefinitions = selectNativeDefinitions(
    nativeDefinitions,
    input.query,
    Math.max(0, AGENT_MODEL_TOOL_LIMIT - externalDefinitions.length),
    input.requiredReadToolIds,
    nativePriorities,
  );
  return applyToolSchemaBudget(prioritizeSelectedDefinitions(
    deduplicateDefinitions([
      ...externalDefinitions,
      ...selectedNativeDefinitions,
    ]),
    input.query,
    input.requiredReadToolIds,
    nativePriorities,
  ));
}

function selectNativeDefinitions(
  definitions: readonly ToolDefinition[],
  query: string | undefined,
  limit: number,
  requiredReadToolIds: readonly string[] = [],
  priorityNativeToolIds: readonly string[] = [],
) {
  const terms = [...new Set(
    (query || "")
      .normalize("NFKD")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((term) => term.length >= 3 && !new Set(["the", "and", "with", "from", "that", "this", "then", "what", "are", "for", "please", "have", "you", "your", "can", "should", "could", "will", "does"]).has(term)),
  )];
  const ranked = definitions
    .map((definition, index) => ({
      definition,
      index,
      exactCanonicalMatch: queryMentionsCanonicalId(query, definition.id),
      score: nativeToolQueryScore(definition, terms),
    }))
    .sort((left, right) =>
      Number(right.exactCanonicalMatch) - Number(left.exactCanonicalMatch) ||
      right.score - left.score ||
      left.definition.riskLevel - right.definition.riskLevel ||
      left.index - right.index
    );
  const conversationPreferences = conversationControlToolPreferences(query);
  const byId = new Map(definitions.map(definition => [definition.id, definition]));
  const preferred = conversationPreferences.flatMap(id => {
    const definition = byId.get(id);
    return definition ? [definition] : [];
  });
  const prioritized = deduplicateDefinitions([
    ...eligibleNativePriorities(definitions, priorityNativeToolIds),
    ...eligibleRequiredReaders(definitions, requiredReadToolIds),
    ...ranked.filter(item => item.exactCanonicalMatch).map(item => item.definition),
    ...preferred,
    // A greeting or thanks has no terms to rank by. It used to admit every
    // admitted tool (32 on a bare "hi", about 25k characters of schemas every
    // turn); it now gets only the small conversational core. Anything with
    // content words still ranks the full set as before.
    ...(terms.length
      ? ranked.filter(item => item.score > 0)
      : ranked.filter(item => CONVERSATIONAL_CORE_TOOL_IDS.has(item.definition.id))
    ).map(item => item.definition),
  ]);
  const selected = selectNativeToolGroups(prioritized, limit, definitions);
  if (
    !selected.some((definition) => definition.id === "app.agents.delegate") ||
    !delegationToolRequested(query, definitions)
  ) {
    return selected;
  }
  const dependencyIds = dynamicDelegationDependencyIds(query);
  return selectNativeToolGroups(deduplicateDefinitions([
    ...definitions.filter((definition) => dependencyIds.has(definition.id)),
    ...prioritized,
  ]), limit, definitions);
}

function selectNativeToolGroups(
  definitions: readonly ToolDefinition[],
  limit: number,
  eligibleDefinitions: readonly ToolDefinition[] = definitions,
) {
  const byId = new Map(eligibleDefinitions.map(definition => [definition.id, definition]));
  const selected = new Map<string, ToolDefinition>();
  for (const definition of definitions) {
    const group = availableNativeToolGroup(definition, byId);
    if (!group) {
      // Preserve an admitted direct reader at the wrapper's priority when its
      // other prerequisite is unavailable. This is a useful recovery route,
      // not permission to restore a filtered dependency.
      for (const id of requiredNativeDependencies[definition.id] || []) {
        const dependency = byId.get(id);
        if (dependency && selected.size < limit) selected.set(id, dependency);
      }
      continue;
    }
    const additions = group
      .filter(item => !selected.has(item.id));
    if (selected.size + additions.length > limit) continue;
    for (const item of additions) selected.set(item.id, item);
  }
  return [...selected.values()];
}

function availableNativeToolGroup(
  definition: ToolDefinition,
  byId: ReadonlyMap<string, ToolDefinition>,
) {
  if (!hasRequiredNativeToolDependencies(definition.id, byId)) return undefined;
  return [
    definition,
    ...(requiredNativeDependencies[definition.id] || []).map(id => byId.get(id)!),
    ...(nativeReadDependencies[definition.id] || []).flatMap(id => {
      const dependency = byId.get(id);
      return dependency ? [dependency] : [];
    }),
  ];
}

function nativeToolQueryScore(
  definition: ToolDefinition,
  terms: readonly string[],
) {
  if (!terms.length) return 0;
  const id = definition.id.toLowerCase();
  const name = definition.name.toLowerCase();
  const description = definition.description.toLowerCase();
  return terms.reduce((score, term) =>
    score +
      (id.includes(term) ? 6 : 0) +
      (name.includes(term) ? 4 : 0) +
      (description.includes(term) ? 1 : 0), 0);
}

function prioritizeSelectedDefinitions(
  definitions: readonly ToolDefinition[],
  query: string | undefined,
  requiredReadToolIds: readonly string[] = [],
  priorityNativeToolIds: readonly string[] = [],
) {
  const normalizedQuery = query?.toLowerCase() || "";
  const exact = definitions
    .filter((definition) => queryMentionsCanonicalId(query, definition.id))
    .sort((left, right) =>
      normalizedQuery.indexOf(left.id.toLowerCase()) -
      normalizedQuery.indexOf(right.id.toLowerCase())
    );
  const delegationSelected = definitions.some(
    (definition) => definition.id === "app.agents.delegate",
  ) && delegationToolRequested(query, definitions);
  const dependencyIds = delegationSelected
    ? dynamicDelegationDependencyIds(query)
    : new Set<string>();
  const dependencies = definitions.filter((definition) =>
    dependencyIds.has(definition.id)
  );
  const byId = new Map(definitions.map(definition => [definition.id, definition]));
  const conversationPreferences = conversationControlToolPreferences(query).flatMap(id => {
    const definition = byId.get(id);
    return definition ? [definition] : [];
  });
  return deduplicateDefinitions([
    ...eligibleNativePriorities(definitions, priorityNativeToolIds),
    ...eligibleRequiredReaders(definitions, requiredReadToolIds),
    ...exact,
    ...dependencies,
    ...conversationPreferences,
    ...definitions,
  ]);
}

function eligibleNativePriorities(definitions: readonly ToolDefinition[], ids: readonly string[]) {
  // Only reorder definitions which survived admission. A priority cannot
  // hydrate a missing tool, widen a custom Agent, or bypass device readiness.
  const byId = new Map(definitions.filter(definition => !isExternalCapabilityId(definition.id))
    .map(definition => [definition.id, definition]));
  return ids.flatMap(id => {
    const definition = byId.get(id);
    return definition ? [definition] : [];
  });
}

function eligibleRequiredReaders(definitions: readonly ToolDefinition[], ids: readonly string[]) {
  const required = new Set(ids);
  return definitions.filter(definition => required.has(definition.id) &&
    definition.riskLevel === 0 && definition.operationClass === "read_only");
}

function delegationToolRequested(
  query: string | undefined,
  definitions: readonly ToolDefinition[],
) {
  const delegate = definitions.find(
    (definition) => definition.id === "app.agents.delegate",
  );
  if (!delegate || !query?.trim()) return false;
  return hasExplicitDynamicDelegationIntent(query);
}

function dynamicDelegationDependencyIds(query: string | undefined) {
  return new Set<string>([
    "app.agents.delegate",
    ...extractExplicitDynamicDelegationReadToolIds(query || ""),
  ]);
}

function queryMentionsCanonicalId(
  query: string | undefined,
  toolId: string,
) {
  if (!query) return false;
  const haystack = query.toLowerCase();
  const needle = toolId.toLowerCase();
  let fromIndex = 0;
  while (fromIndex <= haystack.length - needle.length) {
    const index = haystack.indexOf(needle, fromIndex);
    if (index < 0) return false;
    const before = haystack[index - 1];
    const after = haystack[index + needle.length];
    const sentencePeriod = after === "." &&
      !isCanonicalIdentifierCharacter(haystack[index + needle.length + 1]);
    if (!isCanonicalIdentifierCharacter(before) &&
        (!isCanonicalIdentifierCharacter(after) || sentencePeriod)) return true;
    fromIndex = index + needle.length;
  }
  return false;
}

function isCanonicalIdentifierCharacter(value: string | undefined) {
  return Boolean(value && /[a-z0-9._:@/+~-]/i.test(value));
}

export function applyToolSchemaBudget(
  definitions: readonly ToolDefinition[],
  options: {
    perToolBytes?: number;
    perRunBytes?: number;
  } = {},
): ToolSchemaBudgetResult {
  const perToolBytes = normalizeByteBudget(
    options.perToolBytes,
    AGENT_TOOL_SCHEMA_MAX_BYTES,
  );
  const perRunBytes = normalizeByteBudget(
    options.perRunBytes,
    AGENT_TOOL_SCHEMA_RUN_MAX_BYTES,
  );
  const accepted: ToolDefinition[] = [];
  const acceptedIds = new Set<string>();
  const byId = new Map(definitions.map(definition => [definition.id, definition]));
  const omittedToolIds: string[] = [];
  let schemaBytes = 0;

  for (const definition of definitions) {
    if (acceptedIds.has(definition.id)) continue;
    const availableGroup = availableNativeToolGroup(definition, byId);
    if (!availableGroup) {
      omittedToolIds.push(definition.id);
      continue;
    }
    const group = availableGroup.filter(item => !acceptedIds.has(item.id));
    const byteSizes = group.map(item => serializedSchemaBytes(item.inputSchema));
    const groupBytes = byteSizes.reduce<number>((total, bytes) => total + (bytes ?? 0), 0);
    if (
      byteSizes.some(bytes => bytes === null || bytes > perToolBytes) ||
      schemaBytes + groupBytes > perRunBytes
    ) {
      omittedToolIds.push(definition.id);
      continue;
    }
    for (const item of group) {
      accepted.push(item);
      acceptedIds.add(item.id);
    }
    schemaBytes += groupBytes;
  }

  return { definitions: accepted, omittedToolIds, schemaBytes };
}

/** Stable across ordering, processes, and retries; safe for model function names. */
export function capabilityFunctionName(toolId: string) {
  const hash = createHash("sha256").update(toolId).digest("hex").slice(0, 16);
  const prefix = toolId
    .normalize("NFKD")
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 43) || "tool";
  return `${prefix}_${hash}`;
}

function isExternalCapabilityId(id: string) {
  return id.startsWith("mcp:") || id.startsWith("openapi:");
}

function isEligibleExternalCapability(
  capability: CapabilityDescriptor,
  excluded: ReadonlySet<string>,
) {
  return isExternalCapabilityId(capability.id) &&
    capability.riskLevel < 3 &&
    !excluded.has(capability.id);
}

function relevantActionConnectorKeys(
  capabilities: readonly CapabilityDescriptor[],
) {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const capability of capabilities) {
    if (!isLikelyActionCapability(capability)) continue;
    const key = connectorKey(capability.id);
    if (key && !seen.has(key)) {
      seen.add(key);
      keys.push(key);
      if (keys.length >= AGENT_EXTERNAL_RESOLVER_RESERVE) break;
    }
  }
  return keys;
}

function isLikelyActionCapability(capability: CapabilityDescriptor) {
  return !isResolverCapability(capability) && (
    capability.riskLevel >= 2 ||
    actionOperationPattern.test(searchableOperationText(capability))
  );
}

function isResolverCapability(capability: CapabilityDescriptor) {
  return capability.riskLevel === 0 &&
    resolverOperationPattern.test(searchableOperationText(capability));
}

function searchableOperationText(capability: CapabilityDescriptor) {
  return `${decodeCapabilityText(capability.id)} ${capability.name}`
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2");
}

function decodeCapabilityText(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function connectorKey(id: string) {
  const [source, connectorId, operationId] = id.split(":");
  if (
    !connectorId ||
    !operationId ||
    (source !== "mcp" && source !== "openapi")
  ) {
    return null;
  }
  return `${source}:${connectorId}`;
}

function resolverCapabilitiesForConnectors(
  capabilities: readonly CapabilityDescriptor[],
  actionConnectorKeys: readonly string[],
) {
  const connectorKeys = new Set(actionConnectorKeys);
  return capabilities.filter(
    (capability) =>
      isResolverCapability(capability) &&
      connectorKeys.has(connectorKey(capability.id) || ""),
  );
}

function selectResolverAwareDescriptors(
  primary: readonly CapabilityDescriptor[],
  resolverCandidates: readonly CapabilityDescriptor[],
  actionConnectorKeys: readonly string[],
  limit: number,
) {
  const reserve = resolverReserve(limit);
  if (reserve === 0 || actionConnectorKeys.length === 0) {
    return primary.slice(0, limit);
  }

  const resolvers = selectResolverRoundRobin(
    resolverCandidates,
    actionConnectorKeys,
    reserve,
  );
  if (resolvers.length === 0) {
    return primary.slice(0, limit);
  }

  const selected: CapabilityDescriptor[] = [];
  const selectedIds = new Set<string>();
  const actionBudget = limit - resolvers.length;
  const nonResolvers = primary.filter((capability) => !isResolverCapability(capability));
  const prioritizedActions = [
    ...nonResolvers.filter(isLikelyActionCapability),
    ...nonResolvers.filter((capability) => !isLikelyActionCapability(capability)),
  ];
  for (const capability of prioritizedActions) {
    selected.push(capability);
    selectedIds.add(capability.id);
    if (selected.length >= actionBudget) break;
  }
  for (const resolver of resolvers) {
    if (!selectedIds.has(resolver.id)) {
      selected.push(resolver);
      selectedIds.add(resolver.id);
    }
  }

  for (const capability of [...primary, ...resolverCandidates]) {
    if (selected.length >= limit) break;
    if (!selectedIds.has(capability.id)) {
      selected.push(capability);
      selectedIds.add(capability.id);
    }
  }
  return selected.slice(0, limit);
}

function selectResolverRoundRobin(
  candidates: readonly CapabilityDescriptor[],
  connectorKeys: readonly string[],
  limit: number,
) {
  const grouped = new Map<string, CapabilityDescriptor[]>();
  for (const connector of connectorKeys) grouped.set(connector, []);
  for (const candidate of candidates) {
    const group = grouped.get(connectorKey(candidate.id) || "");
    if (group && !group.some((item) => item.id === candidate.id)) {
      group.push(candidate);
    }
  }

  const selected: CapabilityDescriptor[] = [];
  let index = 0;
  while (selected.length < limit) {
    let found = false;
    for (const connector of connectorKeys) {
      const candidate = grouped.get(connector)?.[index];
      if (!candidate) continue;
      selected.push(candidate);
      found = true;
      if (selected.length >= limit) break;
    }
    if (!found) break;
    index += 1;
  }
  return selected;
}

function resolverReserve(limit: number) {
  return Math.min(
    AGENT_EXTERNAL_RESOLVER_RESERVE,
    Math.max(0, limit - 1),
  );
}

function buildResolverDiscoveryQuery(connectorKeys: readonly string[]) {
  const connectorIds = connectorKeys
    .map((key) => key.slice(key.indexOf(":") + 1))
    .filter(Boolean)
    .map((id) => id.slice(0, 48))
    .join(" ");
  return `${connectorIds} search list get find lookup read`
    .trim()
    .slice(0, CAPABILITY_MAX_QUERY_LENGTH);
}

function connectorSources(
  connectorKeys: readonly string[],
): CapabilitySource[] {
  return [...new Set(
    connectorKeys.map((key) => key.startsWith("mcp:") ? "mcp" as const : "openapi" as const),
  )];
}

function deduplicateDescriptors(
  descriptors: readonly CapabilityDescriptor[],
) {
  return [...new Map(
    descriptors.map((descriptor) => [descriptor.id, descriptor]),
  ).values()];
}

function deduplicateDefinitions(definitions: readonly ToolDefinition[]) {
  return [...new Map(definitions.map((definition) => [definition.id, definition])).values()];
}

function serializedSchemaBytes(schema: Record<string, unknown>) {
  try {
    return Buffer.byteLength(JSON.stringify(schema), "utf8");
  } catch {
    return null;
  }
}

function normalizeByteBudget(value: number | undefined, fallback: number) {
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, Math.floor(value as number));
}

async function searchExternalMetadata(
  input: CapabilitySearchInput,
  search: ProgressiveToolboxDependencies["search"],
) {
  try {
    return (await search(input)).capabilities;
  } catch {
    const fallbackSources = input.sources || (["mcp", "openapi"] as const);
    const settled = await Promise.all(
      fallbackSources.map((source) =>
        search({ ...input, sources: [source] })
          .then((result) => result.capabilities)
          .catch(() => [] as CapabilityDescriptor[]),
      ),
    );
    const merged: CapabilityDescriptor[] = [];
    const maxLength = Math.max(...settled.map((items) => items.length), 0);
    for (let index = 0; index < maxLength; index += 1) {
      for (const items of settled) {
        const item = items[index];
        if (item) merged.push(item);
      }
    }
    return merged;
  }
}
