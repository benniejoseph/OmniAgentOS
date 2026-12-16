import { selectLocalWorkspace } from "./workspace-selection";
import { createHash, randomBytes } from "node:crypto";

import {
  ensureDatabaseSchema,
  getSql,
  hasDatabaseUrl,
  runWithDatabaseSystemScope,
} from "@/lib/db/client";
import { appendScopedDomainEvent } from "@/lib/events/store";
import {
  localComputerCommandFailureMessage, localComputerFailureMetadata,
  type LocalComputerFailureMetadata,
} from "@/lib/local-computer/command-failure";
import {
  LOCAL_COMPUTER_ASAEL_NAVIGATION_CONTRACT_VERSION,
  LOCAL_COMPUTER_WATCHES_NAVIGATION_CONTRACT_VERSION,
  LOCAL_COMPUTER_COMMAND_LEASE_SECONDS,
  LOCAL_COMPUTER_COMMAND_RUNNER_CONTRACT_VERSION,
  LOCAL_COMPUTER_COMMAND_TIMEOUT_MS,
  LOCAL_COMPUTER_EXTENDED_CONTROLS_CONTRACT_VERSION,
  LOCAL_COMPUTER_FAILURE_DETAILS_CONTRACT_VERSION,
  LOCAL_COMPUTER_PROGRAM_TRANSPORT_GRACE_MS,
  LOCAL_COMPUTER_DEVICE_LEASE_SECONDS,
  LOCAL_COMPUTER_NATIVE_CONTRACT_VERSION,
  LOCAL_COMPUTER_OPEN_URL_CONTRACT_VERSION,
  LOCAL_COMPUTER_PRESENT_SCREENSHOT_CONTRACT_VERSION,
  LOCAL_COMPUTER_PROTOCOL_VERSION,
  LOCAL_COMPUTER_SCREENSHOT_COORDINATE_CONTRACT_VERSION,
  LOCAL_COMPUTER_TASK_AUTHORITY_ATTESTED_ACTIONS,
  LOCAL_COMPUTER_TASK_AUTHORITY_CONTRACT_VERSION,
  LOCAL_COMPUTER_TASK_AUTHORITY_UNATTESTED_ERROR_CODE,
  localComputerActionSchema,
  localComputerClickInputSchema,
  localComputerOpenAsaelInputSchema,
  localComputerCommandRunnerSchema,
  localComputerCompletionRequestSchema,
  localComputerResultSchema,
  localComputerRunCommandInputSchema,
  type LocalComputerAction,
  type LocalComputerCompletionRequest,
  type LocalComputerDeviceUpdate,
} from "@/lib/local-computer/contracts";
import {
  LOCAL_ANDROID_NATIVE_CONTRACT_VERSION, LOCAL_ANDROID_TASK_AUTHORITY_ACTIONS,
  localAndroidActionSchema, localAndroidInputs, localAndroidResultSchema,
  localAndroidDeviceUpdateSchema,
  type LocalAndroidAction, type LocalAndroidCompletionRequest, type LocalAndroidDeviceUpdate,
} from "@/lib/local-computer/android-contracts";
import { localComputerKeyNeedsV52 } from "@/lib/local-computer/keyboard-policy";
import type { ExecutionScope } from "@/lib/security/execution-scope";
import {
  deriveExecutionScope,
  executionScopeFromSecurityContext,
} from "@/lib/security/execution-scope";
import type { SecurityContext } from "@/lib/security/types";
import { canonicalJsonSha256 } from "@/lib/tools/effect-receipt";
import {
  getToolExecution,
  isLocalComputerTaskAuthorityExecution,
  openToolExecutionInput,
} from "@/lib/tools/audit-store";

type NativeLocalAction = LocalComputerAction | LocalAndroidAction;
type NativeLocalResult = Omit<ReturnType<typeof localComputerResultSchema.parse>, "observation"> & {
  observation?: ReturnType<typeof localComputerResultSchema.parse>["observation"] | ReturnType<typeof localAndroidResultSchema.parse>["observation"];
};
type LocalComputerSql = ReturnType<typeof getSql>;
const LOCAL_COMPUTER_EPHEMERAL_RESULT_TTL_SECONDS = 5 * 60;

export class LocalComputerUnavailableError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = "LocalComputerUnavailableError";
  }
}

export class LocalComputerCommandError extends Error {
  readonly code: string;
  readonly failure?: LocalComputerFailureMetadata;
  constructor(code: string, message: string, failure?: LocalComputerFailureMetadata) {
    super(message);
    this.name = "LocalComputerCommandError";
    this.code = code;
    this.failure = failure;
  }
}

export async function updateLocalComputerDevice(
  context: SecurityContext,
  input: LocalComputerDeviceUpdate | LocalAndroidDeviceUpdate,
) {
  const native = exactLocalContext(context);
  requireStorage();
  await ensureDatabaseSchema();
  const now = new Date();
  const leaseExpiresAt = new Date(
    now.getTime() + LOCAL_COMPUTER_DEVICE_LEASE_SECONDS * 1_000,
  ).toISOString();
  if (native.platform === "android") localAndroidDeviceUpdateSchema.parse(input);
  else if ("androidApiLevel" in input) throw new LocalComputerUnavailableError("Android readiness cannot register a Mac.");
  const android = "androidApiLevel" in input ? input : undefined;
  const permissions = android ? { ...android.permissions, supported: android.supported, locked: android.locked, foregroundServiceReady: android.foregroundServiceReady, androidApiLevel: android.androidApiLevel } : input.permissions;
  const visualReady = permissions.accessibility === "granted" && (android
      ? android.permissions.screenCapture === "granted" && android.supported && !android.locked && android.foregroundServiceReady && android.androidApiLevel >= 34
      : "screenRecording" in permissions && permissions.screenRecording === "granted");
  const commandRunner = "commandRunner" in input ? input.commandRunner : undefined;
  const commandReady = native.platform === "macos" && native.contractVersion >=
      LOCAL_COMPUTER_COMMAND_RUNNER_CONTRACT_VERSION &&
    commandRunner?.helperInstalled === true &&
    commandRunner.workspaces.length > 0;
  const eligible = input.enabled && (visualReady || commandReady);
  const rows = await getSql()`
    INSERT INTO omni_local_computer_devices (
      tenant_id, owner_actor_id, user_id, mobile_session_id, device_id,
      platform, native_contract_version, enabled, helper_version,
      permission_status, activity_state, command_runner, lifecycle_revision,
      last_seen_at, lease_expires_at, stopped_at, created_at, updated_at
    )
    SELECT
      ${context.tenantId}, ${context.actorId}, ${native.userId}, session.id,
      ${native.deviceId}, ${native.platform}, ${native.contractVersion}, ${eligible},
      ${input.helperVersion}, ${permissions}::jsonb, ${input.activityState},
      ${commandRunner || null}::jsonb, 1, ${now.toISOString()}, ${leaseExpiresAt},
      ${eligible ? null : now.toISOString()}, ${now.toISOString()},
      ${now.toISOString()}
    FROM omni_mobile_sessions session
    WHERE session.id = ${native.sessionId}
      AND session.tenant_id = ${context.tenantId}
      AND session.user_id = ${native.userId}
      AND session.device_id = ${native.deviceId}
      AND session.platform = ${native.platform}
      AND session.client_contract_version >= ${native.platform === "android" ? LOCAL_ANDROID_NATIVE_CONTRACT_VERSION : LOCAL_COMPUTER_NATIVE_CONTRACT_VERSION}
      AND session.client_attested_at IS NOT NULL
      AND session.revoked_at IS NULL
      AND session.refresh_expires_at > NOW()
    ON CONFLICT (tenant_id, owner_actor_id, device_id) DO UPDATE SET
      user_id = EXCLUDED.user_id,
      mobile_session_id = EXCLUDED.mobile_session_id,
      platform = EXCLUDED.platform,
      native_contract_version = EXCLUDED.native_contract_version,
      enabled = EXCLUDED.enabled,
      helper_version = EXCLUDED.helper_version,
      permission_status = EXCLUDED.permission_status,
      activity_state = EXCLUDED.activity_state,
      command_runner = EXCLUDED.command_runner,
      lifecycle_revision = omni_local_computer_devices.lifecycle_revision + 1,
      last_seen_at = EXCLUDED.last_seen_at,
      lease_expires_at = EXCLUDED.lease_expires_at,
      stopped_at = EXCLUDED.stopped_at,
      updated_at = EXCLUDED.updated_at
    RETURNING *
  `;
  if (!rows[0]) {
    throw new LocalComputerUnavailableError(
      "The native session is no longer eligible for local Computer Use.",
    );
  }
  return publicDevice(rows[0]);
}

export async function getLocalComputerDevice(context: SecurityContext, expectedTarget?: "local_macos" | "local_android") {
  const native = exactLocalContext(context, expectedTarget);
  requireStorage();
  await ensureDatabaseSchema();
  const rows = await getSql()`
    SELECT * FROM omni_local_computer_devices
    WHERE tenant_id = ${context.tenantId}
      AND owner_actor_id = ${context.actorId}
      AND device_id = ${native.deviceId}
      AND mobile_session_id = ${native.sessionId}
    LIMIT 1
  `;
  return rows[0] ? publicDevice(rows[0]) : null;
}

export async function startLocalComputerSession(
  context: SecurityContext,
  correlationId: string,
  expectedTarget?: "local_macos" | "local_android",
  selectedWorkspaceId?: string,
) {
  const native = exactLocalContext(context, expectedTarget);
  requireStorage();
  const normalizedCorrelationId = opaque(correlationId, "correlation id", 200);
  await ensureDatabaseSchema();
  const id = `local_computer_session_${digest([
    context.tenantId,
    context.actorId,
    native.deviceId,
    normalizedCorrelationId,
  ]).slice(0, 48)}`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 10 * 60_000).toISOString();
  const deviceRows = await getSql()`
    SELECT command_runner, permission_status
    FROM omni_local_computer_devices
    WHERE tenant_id = ${context.tenantId}
      AND owner_actor_id = ${context.actorId}
      AND device_id = ${native.deviceId}
      AND mobile_session_id = ${native.sessionId}
    LIMIT 1
  `;
  const commandRunner = localComputerCommandRunnerSchema.safeParse(deviceRows[0]?.command_runner);
  const availableWorkspaces = commandRunner.success && commandRunner.data.helperInstalled
    ? commandRunner.data.workspaces.map(({ id: workspaceId, name }) => ({ id: workspaceId, name })) : [];
  let workspaces: readonly { id: string; name: string }[];
  try {
    if (selectedWorkspaceId && native.platform !== "macos") throw new Error("A local project requires This Mac.");
    workspaces = selectLocalWorkspace(availableWorkspaces, selectedWorkspaceId);
  } catch (error) {
    throw new LocalComputerUnavailableError(error instanceof Error ? error.message : "The selected folder is unavailable.");
  }
  const rows = await getSql()`
    INSERT INTO omni_local_computer_sessions (
      id, tenant_id, owner_actor_id, device_id, mobile_session_id,
      correlation_id, state, created_at, expires_at, stopped_at, updated_at
    )
    SELECT
      ${id}, device.tenant_id, device.owner_actor_id, device.device_id,
      device.mobile_session_id, ${normalizedCorrelationId}, 'active',
      ${now.toISOString()}, ${expiresAt}, NULL, ${now.toISOString()}
    FROM omni_local_computer_devices device
    WHERE device.tenant_id = ${context.tenantId}
      AND device.owner_actor_id = ${context.actorId}
      AND device.device_id = ${native.deviceId}
      AND device.mobile_session_id = ${native.sessionId}
      AND device.platform = ${native.platform}
      AND device.enabled
      AND device.lease_expires_at > NOW()
      AND (
        (
          device.permission_status ->> 'accessibility' = 'granted'
          AND (
            (device.platform = 'macos' AND device.permission_status ->> 'screenRecording' = 'granted')
            OR (device.platform = 'android' AND device.permission_status ->> 'screenCapture' = 'granted'
              AND device.permission_status ->> 'supported' = 'true'
              AND device.permission_status ->> 'locked' = 'false'
              AND device.permission_status ->> 'foregroundServiceReady' = 'true'
              AND (device.permission_status ->> 'androidApiLevel')::integer >= 34)
          )
        )
        OR (
          device.platform = 'macos'
          AND device.native_contract_version >= ${LOCAL_COMPUTER_COMMAND_RUNNER_CONTRACT_VERSION}
          AND device.command_runner ->> 'helperInstalled' = 'true'
          AND jsonb_array_length(COALESCE(
            device.command_runner -> 'workspaces',
            '[]'::jsonb
          )) > 0
        )
      )
    ON CONFLICT (tenant_id, owner_actor_id, correlation_id) DO UPDATE SET
      device_id = EXCLUDED.device_id,
      state = 'active',
      expires_at = EXCLUDED.expires_at,
      stopped_at = NULL,
      updated_at = EXCLUDED.updated_at
    WHERE omni_local_computer_sessions.mobile_session_id = EXCLUDED.mobile_session_id
    RETURNING *
  `;
  if (!rows[0]) {
    throw new LocalComputerUnavailableError(
      native.platform === "android" ? "This phone is not ready. Unlock it, enable phone control and start the active phone session in Asael." : "This Mac is not online with visual permissions or an installed command runner workspace.",
    );
  }
  // Immutable per-run binding also applies when a command resumes after approval.
  // No absolute path or repository content leaves the Mac in this receipt.
  await appendLocalComputerEvent({
    executionScope: executionScopeFromSecurityContext(context, {
      correlationId: normalizedCorrelationId, purpose: "local_computer.workspace.bind",
    }),
    type: "local_computer.workspace.bound",
    streamId: `local-computer-session:${id}`,
    eventId: `local_computer_event_${digest([id, "workspace-bound"]).slice(0, 48)}`,
    payload: { schemaVersion: 1, sessionId: id, workspaceId: selectedWorkspaceId ?? null },
  });
  await appendLocalComputerEvent({
    executionScope: executionScopeFromSecurityContext(context, {
      correlationId: normalizedCorrelationId,
      purpose: "local_computer.session.start",
    }),
    type: "local_computer.session.started",
    streamId: `local-computer-session:${id}`,
    // A retried request restarts the same session with a new expiry, so each
    // start is its own event rather than a conflicting rewrite of the first.
    eventId: `local_computer_event_${digest([id, "started", expiresAt]).slice(0, 48)}`,
    payload: {
      schemaVersion: LOCAL_COMPUTER_PROTOCOL_VERSION,
      sessionId: id,
      deviceIdSha256: digest([native.deviceId]),
      expiresAt,
    },
  });
  const permissions = objectRecord(deviceRows[0]?.permission_status);
  return {
    id, deviceId: native.deviceId, expiresAt, workspaces,
    capabilities: {
      asaelNavigationReady: native.platform === "macos" &&
        native.contractVersion >= LOCAL_COMPUTER_ASAEL_NAVIGATION_CONTRACT_VERSION &&
        permissions.accessibility === "granted" && permissions.screenRecording === "granted",
      visualControlReady: permissions.accessibility === "granted" && (native.platform === "android"
        ? permissions.screenCapture === "granted" && permissions.supported === true && permissions.locked === false && permissions.foregroundServiceReady === true && Number(permissions.androidApiLevel) >= 34
        : permissions.screenRecording === "granted"),
      commandRunnerReady: native.platform === "macos" && native.contractVersion >= LOCAL_COMPUTER_COMMAND_RUNNER_CONTRACT_VERSION && workspaces.length > 0,
    },
  };
}

export async function stopLocalComputerDevice(
  context: SecurityContext,
  reason: string,
) {
  const native = exactLocalContext(context);
  requireStorage();
  await ensureDatabaseSchema();
  const now = new Date().toISOString();
  return getSql().transaction(async (sql: LocalComputerSql) => {
    await sql`
      UPDATE omni_local_computer_devices
      SET enabled = FALSE, activity_state = 'stopped', stopped_at = ${now},
          lease_expires_at = ${now}, lifecycle_revision = lifecycle_revision + 1,
          updated_at = ${now}
      WHERE tenant_id = ${context.tenantId}
        AND owner_actor_id = ${context.actorId}
        AND device_id = ${native.deviceId}
        AND mobile_session_id = ${native.sessionId}
    `;
    await sql`
      UPDATE omni_local_computer_sessions
      SET state = 'stopped', stopped_at = ${now}, updated_at = ${now}
      WHERE tenant_id = ${context.tenantId}
        AND owner_actor_id = ${context.actorId}
        AND device_id = ${native.deviceId}
        AND state = 'active'
    `;
    const canceled = await sql`
      UPDATE omni_local_computer_commands command
      SET state = 'canceled', outcome = 'canceled', error_code = 'device_stopped',
          completed_at = ${now}, updated_at = ${now}
      WHERE command.tenant_id = ${context.tenantId}
        AND command.owner_actor_id = ${context.actorId}
        AND command.device_id = ${native.deviceId}
        AND command.state IN ('queued', 'claimed')
      RETURNING id
    `;
    return {
      schemaVersion: LOCAL_COMPUTER_PROTOCOL_VERSION,
      stopped: true as const,
      reason,
      canceledCommands: canceled.length,
    };
  });
}

/** How often a device re-checks an empty queue while its run is thinking. */
export const LOCAL_COMPUTER_IDLE_POLL_MS = 600;
export const LOCAL_COMPUTER_ACTIVE_POLL_MS = 150;
const LOCAL_COMPUTER_ACTIVE_WINDOW_SECONDS = 20;

/**
 * Between two steps of a live run the next command usually arrives within a few
 * seconds, so a device whose session just finished a command polls quickly;
 * an idle device keeps the slow cadence and costs nothing extra.
 */
async function idleClaimPollAfterMs(
  context: SecurityContext,
  native: { deviceId: string; sessionId: string },
) {
  try {
    const rows = await getSql()`
      SELECT 1 FROM omni_local_computer_commands command
      JOIN omni_local_computer_sessions session
        ON session.tenant_id = command.tenant_id AND session.id = command.session_id
      WHERE command.tenant_id = ${context.tenantId}
        AND command.owner_actor_id = ${context.actorId}
        AND command.device_id = ${native.deviceId}
        AND session.mobile_session_id = ${native.sessionId}
        AND session.state = 'active'
        AND command.updated_at > NOW() - make_interval(secs => ${LOCAL_COMPUTER_ACTIVE_WINDOW_SECONDS})
      LIMIT 1
    `;
    return rows[0] ? LOCAL_COMPUTER_ACTIVE_POLL_MS : LOCAL_COMPUTER_IDLE_POLL_MS;
  } catch {
    return LOCAL_COMPUTER_IDLE_POLL_MS;
  }
}

/**
 * A cheap, read-only check used between full claim attempts while a device
 * long-polls: is anything queued for this device? A false positive only costs
 * one extra full claim; a false negative is bounded by the full-claim cadence.
 */
export async function hasQueuedLocalComputerCommand(context: SecurityContext) {
  const native = exactLocalContext(context);
  requireStorage();
  const rows = await getSql()`
    SELECT 1 FROM omni_local_computer_commands command
    WHERE command.tenant_id = ${context.tenantId}
      AND command.owner_actor_id = ${context.actorId}
      AND command.device_id = ${native.deviceId}
      AND command.state = 'queued'
    LIMIT 1
  `;
  return Boolean(rows[0]);
}

export async function claimLocalComputerCommand(context: SecurityContext) {
  const native = exactLocalContext(context);
  requireStorage();
  await ensureDatabaseSchema();
  await getSql()`
    UPDATE omni_local_computer_commands
    SET result = result - 'observation' - 'terminalOutput', state = 'consumed',
        consumed_at = COALESCE(consumed_at, NOW()),
        error_code = COALESCE(error_code, CASE
          WHEN action = 'observe' THEN 'observation_expired'
          WHEN action = 'run_command' THEN 'terminal_output_expired'
          ELSE 'ephemeral_result_expired'
        END),
        updated_at = NOW()
    WHERE tenant_id = ${context.tenantId}
      AND owner_actor_id = ${context.actorId}
      AND device_id = ${native.deviceId}
      AND (result ? 'observation' OR result ? 'terminalOutput')
      AND completed_at <= NOW() - (
        ${LOCAL_COMPUTER_EPHEMERAL_RESULT_TTL_SECONDS} * INTERVAL '1 second'
      )
  `;
  await getSql()`
    UPDATE omni_local_computer_commands command
    SET state = 'failed', outcome = 'failed',
        error_code = 'execution_indeterminate', completed_at = NOW(),
        updated_at = NOW()
    FROM omni_local_computer_sessions session
    WHERE command.tenant_id = ${context.tenantId}
      AND command.owner_actor_id = ${context.actorId}
      AND command.device_id = ${native.deviceId}
      AND session.tenant_id = command.tenant_id
      AND session.id = command.session_id
      AND session.mobile_session_id = ${native.sessionId}
      AND command.state = 'claimed'
      AND command.claim_expires_at <= NOW()
      AND command.action NOT IN ('observe', 'list_apps')
  `;
  const claimToken = randomBytes(32).toString("base64url");
  const claimTokenSha256 = digest([claimToken]);
  const claimExpiresAt = new Date(
    Date.now() + LOCAL_COMPUTER_COMMAND_LEASE_SECONDS * 1_000,
  ).toISOString();
  const rows = await getSql()`
    WITH candidate AS (
      SELECT command.tenant_id, command.id, session.run_id
      FROM omni_local_computer_commands command
      JOIN omni_local_computer_sessions session
        ON session.tenant_id = command.tenant_id
       AND session.id = command.session_id
      JOIN omni_local_computer_devices device
        ON device.tenant_id = command.tenant_id
       AND device.owner_actor_id = command.owner_actor_id
       AND device.device_id = command.device_id
      WHERE command.tenant_id = ${context.tenantId}
        AND command.owner_actor_id = ${context.actorId}
        AND command.device_id = ${native.deviceId}
        AND session.mobile_session_id = ${native.sessionId}
        AND session.run_id IS NOT NULL
        AND ((${native.platform !== "android"} AND command.action <> 'open_asael') OR EXISTS (
          SELECT 1 FROM omni_agent_runs active_run
          WHERE active_run.tenant_id = command.tenant_id AND active_run.owner_actor_id = command.owner_actor_id
            AND active_run.id = session.run_id
            AND (active_run.status = 'running' OR (active_run.status IN ('waiting_approval', 'resuming')
              AND active_run.continuation #>> '{pendingToolCall,executionId}' = command.execution_id))
        ))
        AND session.state = 'active'
        AND session.expires_at > NOW()
        AND device.platform = ${native.platform}
        AND device.enabled
        AND device.lease_expires_at > NOW()
        AND (command.action <> 'open_asael' OR (
          device.mobile_session_id = session.mobile_session_id
          AND device.native_contract_version >= ${LOCAL_COMPUTER_ASAEL_NAVIGATION_CONTRACT_VERSION}
          AND device.permission_status ->> 'accessibility' = 'granted'
          AND device.permission_status ->> 'screenRecording' = 'granted'
        ))
        AND command.expires_at > NOW()
        AND (
          command.state = 'queued'
          OR (
            command.state = 'claimed'
            AND command.claim_expires_at <= NOW()
            AND command.action IN ('observe', 'list_apps')
          )
        )
      ORDER BY command.created_at, command.id COLLATE "C"
      FOR UPDATE OF command SKIP LOCKED
      LIMIT 1
    )
    UPDATE omni_local_computer_commands command
    SET state = 'claimed', claim_token_sha256 = ${claimTokenSha256},
        claim_generation = command.claim_generation + 1,
        claimed_at = NOW(), claim_expires_at = CASE
          WHEN command.action = 'run_command' THEN command.expires_at
          ELSE LEAST(command.expires_at, ${claimExpiresAt}::timestamptz)
        END,
        updated_at = NOW()
    FROM candidate
    WHERE command.tenant_id = candidate.tenant_id
      AND command.id = candidate.id
    RETURNING command.*, candidate.run_id
  `;
  if (!rows[0]) {
    return {
      schemaVersion: LOCAL_COMPUTER_PROTOCOL_VERSION,
      command: null,
      pollAfterMs: await idleClaimPollAfterMs(context, native),
    };
  }
  const row = rows[0];
  let commandInput: Record<string, unknown>;
  let taskAuthority = false;
  try {
    const execution = await getToolExecution(String(row.execution_id), {
      tenantId: context.tenantId,
    });
    if (
      !execution ||
      (row.action === "open_asael" && (
        execution.id !== String(row.execution_id) || execution.tenantId !== context.tenantId ||
        execution.actorId !== context.actorId
      )) ||
      ((native.platform === "android" || row.action === "open_asael") && (execution.status !== "executing" || execution.dryRun)) ||
      execution.toolId !== toolIdForLocalComputerAction(
        (native.platform === "android" ? localAndroidActionSchema : localComputerActionSchema).parse(row.action), native.platform,
      )
    ) {
      throw new Error("The governed tool execution binding is unavailable.");
    }
    commandInput = openToolExecutionInput(execution);
    if (row.action === "open_asael") localComputerOpenAsaelInputSchema.parse(commandInput);
    if (canonicalJsonSha256(commandInput) !== String(row.input_sha256)) {
      throw new Error("The governed tool input digest does not match.");
    }
    taskAuthority = isLocalComputerTaskAuthorityExecution(execution) &&
      (native.platform === "android" ? LOCAL_ANDROID_TASK_AUTHORITY_ACTIONS : LOCAL_COMPUTER_TASK_AUTHORITY_ATTESTED_ACTIONS).has(String(row.action));
  } catch (error) {
    await getSql()`
      UPDATE omni_local_computer_commands
      SET state = 'failed', outcome = 'failed', error_code = 'invalid_binding',
          completed_at = NOW(), updated_at = NOW()
      WHERE tenant_id = ${context.tenantId}
        AND owner_actor_id = ${context.actorId}
        AND id = ${String(row.id)}
        AND state = 'claimed'
    `;
    throw new LocalComputerCommandError(
      "invalid_binding",
      error instanceof Error
        ? error.message
        : "The governed local computer command binding is invalid.",
    );
  }
  if (
    native.contractVersion < requiredNativeContractVersionForCommand(
      (native.platform === "android" ? localAndroidActionSchema : localComputerActionSchema).parse(row.action), commandInput, native.platform,
    )
  ) {
    // Recheck at dispatch: the app may have been replaced after the exact
    // action was queued. A stale client receives no unsupported command.
    await getSql()`
      UPDATE omni_local_computer_commands
      SET state = 'failed', outcome = 'failed', error_code = 'native_upgrade_required',
          completed_at = NOW(), updated_at = NOW()
      WHERE tenant_id = ${context.tenantId}
        AND owner_actor_id = ${context.actorId}
        AND id = ${String(row.id)}
        AND state = 'claimed'
    `;
    return { schemaVersion: LOCAL_COMPUTER_PROTOCOL_VERSION, command: null, pollAfterMs: 0 };
  }
  if (
    taskAuthority &&
    native.contractVersion < LOCAL_COMPUTER_TASK_AUTHORITY_CONTRACT_VERSION
  ) {
    // Task authority alone approved this action, and this client cannot check
    // its real on-screen target. The Mac never receives the command; the
    // executor offers the same action for the user's review instead.
    await getSql()`
      UPDATE omni_local_computer_commands
      SET state = 'failed', outcome = 'failed',
          error_code = ${LOCAL_COMPUTER_TASK_AUTHORITY_UNATTESTED_ERROR_CODE},
          completed_at = NOW(), updated_at = NOW()
      WHERE tenant_id = ${context.tenantId}
        AND owner_actor_id = ${context.actorId}
        AND id = ${String(row.id)}
        AND state = 'claimed'
    `;
    return {
      schemaVersion: LOCAL_COMPUTER_PROTOCOL_VERSION,
      command: null,
      pollAfterMs: 0,
    };
  }
  return {
    schemaVersion: LOCAL_COMPUTER_PROTOCOL_VERSION,
    command: {
      schemaVersion: LOCAL_COMPUTER_PROTOCOL_VERSION,
      id: String(row.id),
      runId: opaque(String(row.run_id), "run id", 240),
      executionId: opaque(String(row.execution_id), "execution id", 240),
      action: (native.platform === "android" ? localAndroidActionSchema : localComputerActionSchema).parse(row.action),
      input: localComputerHelperInput(
        (native.platform === "android" ? localAndroidActionSchema : localComputerActionSchema).parse(row.action),
        commandInput,
      ),
      presentScreenshot:
        (row.action === "observe" || row.action === "open_url") &&
        commandInput.presentScreenshot === true,
      claimToken,
      claimGeneration: Number(row.claim_generation),
      expiresAt: dateText(row.expires_at),
      ...(native.platform === "macos" &&
        native.contractVersion >= LOCAL_COMPUTER_FAILURE_DETAILS_CONTRACT_VERSION
        ? { failureDetailsVersion: 1 as const } : {}),
      // The helper checks the real target of a task-authorized action and
      // refuses one that task authority does not cover.
      ...(taskAuthority ? { authority: "task" as const } : {}),
    },
    pollAfterMs: 0,
  };
}

function localComputerHelperInput(
  action: NativeLocalAction,
  input: Record<string, unknown>,
) {
  const {
    interactionPurpose: _interactionPurpose,
    ...nativeInput
  } = input;
  void _interactionPurpose;
  if (action !== "observe" && action !== "open_url") return nativeInput;
  const {
    presentScreenshot: _presentScreenshot,
    ...helperInput
  } = nativeInput;
  void _presentScreenshot;
  return helperInput;
}

/**
 * The fast worker calls this bounded scrub every few seconds. The ordinary
 * retention sweep remains a backstop, but screenshot bytes do not wait for
 * that multi-hour cadence.
 */
export async function scrubExpiredLocalComputerObservations(
  input: { limit?: number } = {},
) {
  if (!hasDatabaseUrl()) {
    return { scrubbed: 0, moreAvailable: false };
  }
  const limit = Math.min(Math.max(input.limit || 100, 1), 1_000);
  await ensureDatabaseSchema();
  const rows = await runWithDatabaseSystemScope(
    "ephemeral local computer observation scrub",
    () => getSql()`
      WITH expired AS (
        SELECT ctid
        FROM omni_local_computer_commands
        WHERE (result ? 'observation' OR result ? 'terminalOutput')
          AND completed_at <= NOW() - (
            ${LOCAL_COMPUTER_EPHEMERAL_RESULT_TTL_SECONDS} * INTERVAL '1 second'
          )
        ORDER BY completed_at ASC, tenant_id ASC, id ASC
        FOR UPDATE SKIP LOCKED
        LIMIT ${limit}
      )
      UPDATE omni_local_computer_commands target
      SET result = target.result - 'observation' - 'terminalOutput',
          state = 'consumed',
          consumed_at = COALESCE(target.consumed_at, NOW()),
          error_code = COALESCE(target.error_code, CASE
            WHEN target.action = 'observe' THEN 'observation_expired'
            WHEN target.action = 'run_command' THEN 'terminal_output_expired'
            ELSE 'ephemeral_result_expired'
          END),
          updated_at = NOW()
      FROM expired
      WHERE target.ctid = expired.ctid
      RETURNING target.id
    `,
  );
  return {
    scrubbed: rows.length,
    moreAvailable: rows.length >= limit,
  };
}

export async function completeLocalComputerCommand(
  context: SecurityContext,
  commandId: string,
  completion: LocalComputerCompletionRequest | LocalAndroidCompletionRequest,
) {
  const native = exactLocalContext(context);
  requireStorage();
  const id = opaque(commandId, "command id", 80);
  // Revalidate at persistence as well as the route boundary. Refusal details
  // contain only enums, never native OSLog, app content, points or window IDs.
  const macCompletion = native.platform === "macos"
    ? localComputerCompletionRequestSchema.parse(completion) : undefined;
  const result = completion.result ||
    (macCompletion?.failure ? { failure: macCompletion.failure } : null);
  const hasTerminalOutput = Boolean(completion.result &&
    "terminalOutput" in completion.result && completion.result.terminalOutput);
  const resultSha256 = result ? canonicalJsonSha256(result) : null;
  await ensureDatabaseSchema();
  const rows = await getSql()`
    UPDATE omni_local_computer_commands
    SET state = ${completion.outcome === "succeeded" ? "completed" : completion.outcome},
        outcome = ${completion.outcome}, result = ${result}::jsonb,
        result_sha256 = ${resultSha256}, error_code = ${completion.errorCode || null},
        completed_at = NOW(), updated_at = NOW()
    WHERE tenant_id = ${context.tenantId}
      AND owner_actor_id = ${context.actorId}
      AND device_id = ${native.deviceId}
      AND id = ${id}
      AND EXISTS (SELECT 1 FROM omni_local_computer_sessions session
        JOIN omni_local_computer_devices device ON device.tenant_id = session.tenant_id AND device.owner_actor_id = session.owner_actor_id AND device.device_id = session.device_id
        WHERE session.tenant_id = omni_local_computer_commands.tenant_id AND session.id = omni_local_computer_commands.session_id
          AND session.mobile_session_id = ${native.sessionId} AND device.mobile_session_id = ${native.sessionId} AND device.platform = ${native.platform})
      AND state = 'claimed'
      AND (
        ${completion.outcome !== "succeeded"}
        OR (action = 'run_command' AND ${hasTerminalOutput})
        OR (action <> 'run_command' AND NOT ${hasTerminalOutput})
      )
      AND claim_token_sha256 = ${digest([completion.claimToken])}
      AND claim_expires_at > NOW()
    RETURNING *
  `;
  if (!rows[0]) {
    const existing = await getSql()`
      SELECT * FROM omni_local_computer_commands
      WHERE tenant_id = ${context.tenantId}
        AND owner_actor_id = ${context.actorId}
        AND device_id = ${native.deviceId}
        AND id = ${id}
        AND EXISTS (SELECT 1 FROM omni_local_computer_sessions session
          WHERE session.tenant_id = omni_local_computer_commands.tenant_id AND session.id = omni_local_computer_commands.session_id
            AND session.mobile_session_id = ${native.sessionId})
      LIMIT 1
    `;
    const row = existing[0];
    if (
      row &&
      digest([completion.claimToken]) === row.claim_token_sha256 &&
      completion.outcome === row.outcome &&
      (completion.errorCode || null) === (row.error_code || null) &&
      resultSha256 === (row.result_sha256 || null)
    ) {
      return completionReceipt(row);
    }
    throw new LocalComputerUnavailableError(
      "The local computer command claim expired or no longer matches this device.",
    );
  }
  return completionReceipt(rows[0]);
}

export async function executeLocalComputerCommand(input: {
  action: NativeLocalAction;
  platform?: "macos" | "android";
  toolInput: Record<string, unknown>;
  executionId: string;
  runId: string;
  executionScope: ExecutionScope;
  abortSignal?: AbortSignal;
}) {
  requireStorage();
  await ensureDatabaseSchema();
  const command = await enqueueLocalComputerCommand(input);
  return waitForLocalComputerCommand(command, input);
}

async function enqueueLocalComputerCommand(input: {
  action: NativeLocalAction;
  platform?: "macos" | "android";
  toolInput: Record<string, unknown>;
  executionId: string;
  runId: string;
  executionScope: ExecutionScope;
}) {
  const platform = input.platform || "macos";
  const action = (platform === "android" ? localAndroidActionSchema : localComputerActionSchema).parse(input.action);
  if (platform === "android") localAndroidInputs[localAndroidActionSchema.parse(action)].parse(input.toolInput);
  if (action === "open_asael" && !localComputerOpenAsaelInputSchema.safeParse(input.toolInput).success) {
    throw new LocalComputerCommandError("invalid_input", "Select one of Today, Assistant, Work, Library or History.");
  }
  const clickInput = action === "click"
    ? localComputerClickInputSchema.safeParse(input.toolInput)
    : undefined;
  const runCommandInput = action === "run_command"
    ? localComputerRunCommandInputSchema.safeParse(input.toolInput)
    : undefined;
  if (clickInput && !clickInput.success) {
    throw new LocalComputerCommandError(
      "invalid_input",
      "A local Mac click must identify one observed element or one exact screenshot-pixel point.",
    );
  }
  if (runCommandInput && !runCommandInput.success) {
    throw new LocalComputerCommandError(
      "invalid_input",
      runCommandInput.error.issues[0]?.message ||
        "A local Mac command must use one advertised workspace and a bounded direct executable.",
    );
  }
  const toolInput = clickInput?.success
    ? clickInput.data
    : runCommandInput?.success
      ? runCommandInput.data
      : input.toolInput;
  const commandWorkspaceId = runCommandInput?.success
    ? runCommandInput.data.workspaceId
    : "";
  const executionId = opaque(input.executionId, "execution id", 240);
  const runId = opaque(input.runId, "run id", 240);
  const commandId = `local_computer_command_${digest([
    input.executionScope.tenantId,
    input.executionScope.initiatingActorId || "",
    executionId,
  ]).slice(0, 48)}`;
  const now = new Date();
  const expiresAt = new Date(
    now.getTime() + (runCommandInput?.success
      ? runCommandInput.data.timeoutSeconds * 1_000 + LOCAL_COMPUTER_PROGRAM_TRANSPORT_GRACE_MS
      : LOCAL_COMPUTER_COMMAND_TIMEOUT_MS),
  ).toISOString();
  const inputSha256 = canonicalJsonSha256(toolInput);
  const requiredNativeContractVersion =
    requiredNativeContractVersionForCommand(action, toolInput, platform);
  // Approval resume deliberately carries no native-version authority. Resolve
  // compatibility from the exact v180 run-bound local session and its current
  // server-side device/native-login rows in the same transaction as enqueue.
  const binding = await getSql().transaction(async (sql: LocalComputerSql) => {
    const sessions = await sql`
      WITH eligible_session AS MATERIALIZED (
        SELECT
          session.tenant_id,
          session.id,
          session.device_id,
          run.id AS run_id
        FROM omni_local_computer_sessions session
        JOIN omni_local_computer_devices device
          ON device.tenant_id = session.tenant_id
         AND device.owner_actor_id = session.owner_actor_id
         AND device.device_id = session.device_id
         AND device.mobile_session_id = session.mobile_session_id
        JOIN omni_mobile_sessions native_session
          ON native_session.id = session.mobile_session_id
         AND native_session.tenant_id = session.tenant_id
         AND native_session.user_id = device.user_id
         AND native_session.device_id = session.device_id
        JOIN omni_agent_runs run
          ON run.id = ${runId}
         AND run.tenant_id = session.tenant_id
         AND run.owner_actor_id = session.owner_actor_id
        JOIN omni_events run_binding
          ON run_binding.tenant_id = run.tenant_id
         AND run_binding.actor_id = run.owner_actor_id
         AND run_binding.stream_id = 'run:' || run.id
         AND run_binding.type = 'run.scope_bound'
         AND run_binding.correlation_id = session.correlation_id
        WHERE session.tenant_id = ${input.executionScope.tenantId}
          AND session.owner_actor_id = ${input.executionScope.initiatingActorId || ""}
          AND session.correlation_id = ${input.executionScope.correlationId}
          AND session.state = 'active'
          AND session.expires_at > NOW()
          AND (session.run_id IS NULL OR session.run_id = run.id)
          AND (${platform !== "android" && action !== "open_asael"} OR run.status = 'running' OR (run.status IN ('waiting_approval', 'resuming')
            AND run.continuation #>> '{pendingToolCall,executionId}' = ${executionId}))
          AND device.platform = ${platform}
          AND device.native_contract_version >= ${requiredNativeContractVersion}
          AND device.enabled
          AND device.lease_expires_at > NOW()
          AND (
            ${action === "run_command"}
            OR (
              device.permission_status ->> 'accessibility' = 'granted'
              AND (
            (device.platform = 'macos' AND device.permission_status ->> 'screenRecording' = 'granted')
            OR (device.platform = 'android' AND device.permission_status ->> 'screenCapture' = 'granted'
              AND device.permission_status ->> 'supported' = 'true'
              AND device.permission_status ->> 'locked' = 'false'
              AND device.permission_status ->> 'foregroundServiceReady' = 'true'
              AND (device.permission_status ->> 'androidApiLevel')::integer >= 34)
          )
            )
          )
          AND (
            ${action !== "run_command"}
            OR (
              device.command_runner ->> 'helperInstalled' = 'true'
              AND NOT EXISTS (
                SELECT 1 FROM omni_events workspace_binding
                WHERE workspace_binding.tenant_id = session.tenant_id
                  AND workspace_binding.actor_id = session.owner_actor_id
                  AND workspace_binding.stream_id = 'local-computer-session:' || session.id
                  AND workspace_binding.type = 'local_computer.workspace.bound'
                  AND COALESCE(workspace_binding.payload ->> 'workspaceId', '') <> ''
                  AND workspace_binding.payload ->> 'workspaceId' <> ${commandWorkspaceId}
              )
              AND EXISTS (
                SELECT 1
                FROM jsonb_array_elements(
                  COALESCE(
                    device.command_runner -> 'workspaces',
                    '[]'::jsonb
                  )
                ) workspace
                WHERE workspace ->> 'id' = ${commandWorkspaceId}
              )
            )
          )
          AND native_session.platform = ${platform}
          AND native_session.client_contract_version >= ${requiredNativeContractVersion}
          AND native_session.client_attested_at IS NOT NULL
          AND native_session.revoked_at IS NULL
          AND native_session.refresh_expires_at > NOW()
      )
      UPDATE omni_local_computer_sessions session
      SET run_id = eligible_session.run_id, updated_at = ${now.toISOString()}
      FROM eligible_session
      WHERE session.tenant_id = eligible_session.tenant_id
        AND session.id = eligible_session.id
      RETURNING session.id, session.device_id, session.run_id
    `;
    if (!sessions[0] || String(sessions[0].run_id) !== runId) {
      return { rows: [], sessionId: null, deviceId: null };
    }
    const sessionId = String(sessions[0].id);
    const deviceId = String(sessions[0].device_id);
    const rows = await sql`
      INSERT INTO omni_local_computer_commands (
        id, tenant_id, owner_actor_id, session_id, device_id, execution_id,
        action, input_sha256, state, claim_generation, expires_at, created_at,
        updated_at
      )
      SELECT
        ${commandId}, session.tenant_id, session.owner_actor_id, session.id,
        session.device_id, ${executionId}, ${action}, ${inputSha256},
        'queued', 0, ${expiresAt}, ${now.toISOString()}, ${now.toISOString()}
      FROM omni_local_computer_sessions session
      JOIN omni_local_computer_devices device
        ON device.tenant_id = session.tenant_id
       AND device.owner_actor_id = session.owner_actor_id
       AND device.device_id = session.device_id
       AND device.mobile_session_id = session.mobile_session_id
      JOIN omni_mobile_sessions native_session
        ON native_session.id = session.mobile_session_id
       AND native_session.tenant_id = session.tenant_id
       AND native_session.user_id = device.user_id
       AND native_session.device_id = session.device_id
      WHERE session.tenant_id = ${input.executionScope.tenantId}
        AND session.owner_actor_id = ${input.executionScope.initiatingActorId || ""}
        AND session.id = ${sessionId}
        AND session.device_id = ${deviceId}
        AND session.correlation_id = ${input.executionScope.correlationId}
        AND session.run_id = ${runId}
        AND session.state = 'active'
        AND session.expires_at > NOW()
        AND device.platform = ${platform}
        AND device.native_contract_version >= ${requiredNativeContractVersion}
        AND device.enabled
        AND device.lease_expires_at > NOW()
        AND (
          ${action === "run_command"}
          OR (
            device.permission_status ->> 'accessibility' = 'granted'
            AND (
            (device.platform = 'macos' AND device.permission_status ->> 'screenRecording' = 'granted')
            OR (device.platform = 'android' AND device.permission_status ->> 'screenCapture' = 'granted'
              AND device.permission_status ->> 'supported' = 'true'
              AND device.permission_status ->> 'locked' = 'false'
              AND device.permission_status ->> 'foregroundServiceReady' = 'true'
              AND (device.permission_status ->> 'androidApiLevel')::integer >= 34)
          )
          )
        )
        AND (
          ${action !== "run_command"}
          OR (
            device.command_runner ->> 'helperInstalled' = 'true'
            AND NOT EXISTS (
              SELECT 1 FROM omni_events workspace_binding
              WHERE workspace_binding.tenant_id = session.tenant_id
                AND workspace_binding.actor_id = session.owner_actor_id
                AND workspace_binding.stream_id = 'local-computer-session:' || session.id
                AND workspace_binding.type = 'local_computer.workspace.bound'
                AND COALESCE(workspace_binding.payload ->> 'workspaceId', '') <> ''
                AND workspace_binding.payload ->> 'workspaceId' <> ${commandWorkspaceId}
            )
            AND EXISTS (
              SELECT 1
              FROM jsonb_array_elements(
                COALESCE(
                  device.command_runner -> 'workspaces',
                  '[]'::jsonb
                )
              ) workspace
              WHERE workspace ->> 'id' = ${commandWorkspaceId}
            )
          )
        )
        AND native_session.platform = ${platform}
        AND native_session.client_contract_version >= ${requiredNativeContractVersion}
        AND native_session.client_attested_at IS NOT NULL
        AND native_session.revoked_at IS NULL
        AND native_session.refresh_expires_at > NOW()
      ON CONFLICT (tenant_id, owner_actor_id, execution_id) DO UPDATE SET
        updated_at = omni_local_computer_commands.updated_at
      RETURNING *
    `;
    return { rows, sessionId, deviceId };
  }) as {
    rows: Record<string, unknown>[];
    sessionId: string | null;
    deviceId: string | null;
  };
  const rows = binding.rows;
  if (!rows[0]) {
    throw new LocalComputerUnavailableError(
      "The exact selected device session is offline, stopped, expired, incompatible with this action, or does not belong to this run.",
    );
  }
  const row = rows[0];
  if (
    row.action !== action ||
    String(row.input_sha256) !== inputSha256 ||
    String(row.session_id) !== binding.sessionId ||
    String(row.device_id) !== binding.deviceId
  ) {
    throw new LocalComputerCommandError(
      "command_binding_mismatch",
      "The existing local computer command does not match this governed execution.",
    );
  }
  await appendLocalComputerEvent({
    executionScope: deriveExecutionScope(input.executionScope, {
      executingPrincipalType: "system",
      executingPrincipalId: "local-computer-router",
      causationId: executionId,
      purpose: "local_computer.command.queued",
    }),
    type: "local_computer.command.queued",
    streamId: `local-computer-command:${commandId}`,
    eventId: `local_computer_event_${digest([commandId, "queued"]).slice(0, 48)}`,
    payload: {
      schemaVersion: LOCAL_COMPUTER_PROTOCOL_VERSION,
      commandId,
      sessionId: String(row.session_id),
      runId,
      deviceIdSha256: digest([String(row.device_id)]),
      executionId,
      action,
      inputSha256: canonicalJsonSha256(toolInput),
      expiresAt: dateText(row.expires_at),
    },
  });
  return { id: commandId, expiresAt: dateText(row.expires_at), platform };
}

async function waitForLocalComputerCommand(
  command: { id: string; expiresAt: string; platform: "android" | "macos" },
  input: {
    executionScope: ExecutionScope;
    executionId: string;
    abortSignal?: AbortSignal;
  },
) {
  const waitStartedAt = Date.now();
  while (Date.now() < Date.parse(command.expiresAt)) {
    if (input.abortSignal?.aborted) {
      throw input.abortSignal.reason || new DOMException("Aborted", "AbortError");
    }
    const rows = await getSql()`
      SELECT * FROM omni_local_computer_commands
      WHERE tenant_id = ${input.executionScope.tenantId}
        AND owner_actor_id = ${input.executionScope.initiatingActorId || ""}
        AND id = ${command.id}
      LIMIT 1
    `;
    const row = rows[0];
    if (!row) {
      throw new LocalComputerCommandError(
        "command_missing",
        "The local computer command disappeared before completion.",
      );
    }
    if (row.state === "completed" || row.state === "consumed") {
      if (
        (row.action === "observe" || row.action === "run_command") &&
        Date.now() >=
          Date.parse(dateText(row.completed_at)) +
            LOCAL_COMPUTER_EPHEMERAL_RESULT_TTL_SECONDS * 1_000
      ) {
        await getSql()`
          UPDATE omni_local_computer_commands
          SET result = result - 'observation' - 'terminalOutput',
              state = 'consumed',
              consumed_at = COALESCE(consumed_at, NOW()),
              error_code = COALESCE(error_code, ${row.action === "observe"
                ? "observation_expired"
                : "terminal_output_expired"}),
              updated_at = NOW()
          WHERE tenant_id = ${input.executionScope.tenantId}
            AND owner_actor_id = ${input.executionScope.initiatingActorId || ""}
            AND id = ${command.id}
            AND (result ? 'observation' OR result ? 'terminalOutput')
        `;
        throw new LocalComputerCommandError(
          row.action === "observe"
            ? "observation_expired"
            : "terminal_output_expired",
          row.action === "observe"
            ? "The local Mac observation expired before it could be consumed."
            : "The local Mac command output expired before it could be consumed.",
        );
      }
      if (
        row.state === "consumed" &&
        (row.action === "observe" || row.action === "run_command")
      ) {
        throw new LocalComputerCommandError(
          row.action === "observe"
            ? "observation_consumed"
            : "terminal_output_consumed",
          row.action === "observe"
            ? "The local Mac observation was already consumed. Run a fresh observe command."
            : "The local Mac command output was already consumed and cannot be replayed.",
        );
      }
      const parsed = (command.platform === "android" ? localAndroidResultSchema : localComputerResultSchema).safeParse(row.result);
      if (!parsed.success) {
        throw new LocalComputerCommandError(
          "invalid_result",
          "The selected device returned an invalid bounded observation.",
        );
      }
      const result: NativeLocalResult = parsed.data;
      if (row.action === "run_command" && !result.terminalOutput) {
        throw new LocalComputerCommandError(
          "terminal_output_missing",
          "The installed Mac returned no bounded output for the governed command.",
        );
      }
      const publicResult = stripEphemeralResult(result);
      if (row.state === "completed") {
        const consumed = await getSql()`
          UPDATE omni_local_computer_commands
          SET state = 'consumed', result = ${publicResult}::jsonb,
              consumed_at = NOW(), updated_at = NOW()
          WHERE tenant_id = ${input.executionScope.tenantId}
            AND owner_actor_id = ${input.executionScope.initiatingActorId || ""}
            AND id = ${command.id}
            AND state = 'completed'
          RETURNING id
        `;
        if (
          (row.action === "observe" || row.action === "run_command") &&
          !consumed[0]
        ) {
          throw new LocalComputerCommandError(
            row.action === "observe"
              ? "observation_consumed"
              : "terminal_output_consumed",
            row.action === "observe"
              ? "The local Mac observation was already consumed. Run a fresh observe command."
              : "The local Mac command output was already consumed and cannot be replayed.",
          );
        }
      }
      await appendLocalComputerEvent({
        executionScope: deriveExecutionScope(input.executionScope, {
          executingPrincipalType: "system",
          executingPrincipalId: "local-computer-router",
          causationId: input.executionId,
          purpose: "local_computer.command.completed",
        }),
        type: "local_computer.command.completed",
        streamId: `local-computer-command:${command.id}`,
        eventId: `local_computer_event_${digest([command.id, "completed"]).slice(0, 48)}`,
        payload: {
          schemaVersion: LOCAL_COMPUTER_PROTOCOL_VERSION,
          commandId: command.id,
          executionId: input.executionId,
          action: String(row.action),
          resultSha256: String(row.result_sha256),
          observationDisclosedEphemerally: Boolean(result.observation),
          terminalOutputDisclosedEphemerally: Boolean(result.terminalOutput),
        },
      });
      return {
        publicResult,
        observation: result.observation,
        terminalOutput: result.terminalOutput,
      };
    }
    if (["failed", "canceled", "expired"].includes(String(row.state))) {
      const code = String(row.error_code || row.state);
      const nativeFailure = row.result && typeof row.result === "object"
        ? (row.result as Record<string, unknown>).failure : undefined;
      throw new LocalComputerCommandError(
        code, localComputerCommandFailureMessage(code, command.platform, nativeFailure),
        command.platform === "macos" ? localComputerFailureMetadata(code, nativeFailure) : undefined,
      );
    }
    // A step usually finishes within seconds; look often at first, then back off.
    await delay(
      Date.now() - waitStartedAt < 8_000 ? 120 : 350,
      input.abortSignal,
    );
  }
  await getSql()`
    UPDATE omni_local_computer_commands
    SET state = 'expired', outcome = 'failed', error_code = 'command_timeout',
        completed_at = NOW(), updated_at = NOW()
    WHERE tenant_id = ${input.executionScope.tenantId}
      AND owner_actor_id = ${input.executionScope.initiatingActorId || ""}
      AND id = ${command.id}
      AND state IN ('queued', 'claimed')
  `;
  throw new LocalComputerCommandError(
    "command_timeout",
    "The selected device did not acknowledge the governed action before its lease expired. Observe before trying another action.",
  );
}

function stripEphemeralResult(
  result: NativeLocalResult,
) {
  if (result.terminalOutput) {
    const output = result.terminalOutput;
    return {
      summary: result.summary,
      data: {
        effectVerdict: "confirmed",
        exitCode: output.exitCode,
        durationMs: output.durationMs,
        stdoutBytes: output.stdoutBytes,
        stderrBytes: output.stderrBytes,
        stdoutSha256: output.stdoutSha256,
        stderrSha256: output.stderrSha256,
        stdoutTruncated: output.stdoutTruncated,
        stderrTruncated: output.stderrTruncated,
      },
    };
  }
  const {
    observation: _observation,
    terminalOutput: _terminalOutput,
    ...publicResult
  } = result;
  void _observation;
  void _terminalOutput;
  return publicResult;
}

function exactLocalContext(context: SecurityContext, expectedTarget?: "local_macos" | "local_android") {
  if (
    context.source !== "mobile" ||
    !context.native ||
    !["macos", "android"].includes(context.native.platform) ||
    (expectedTarget !== undefined && expectedTarget !== `local_${context.native.platform}`) ||
    !context.auth?.userId ||
    !context.auth.sessionId ||
    (context.native.clientContractVersion || 0) <
      (context.native?.platform === "android" ? LOCAL_ANDROID_NATIVE_CONTRACT_VERSION : LOCAL_COMPUTER_NATIVE_CONTRACT_VERSION)
  ) {
    throw new LocalComputerUnavailableError(
      "An authenticated, matching native Mac (v11+) or Android phone (v53+) session is required.",
    );
  }
  return {
    platform: context.native.platform as "macos" | "android",
    deviceId: context.native.deviceId,
    userId: context.auth.userId,
    sessionId: context.auth.sessionId,
    contractVersion: context.native.clientContractVersion!,
  } as const;
}

function requireStorage() {
  if (!hasDatabaseUrl()) {
    throw new LocalComputerUnavailableError(
      "Durable storage is required for device-bound Computer Use.",
    );
  }
}

function publicDevice(row: Record<string, unknown>) {
  const permissions = objectRecord(row.permission_status);
  const commandRunner = localComputerCommandRunnerSchema.safeParse(
    row.command_runner,
  );
  const online = Boolean(row.enabled) && Date.parse(dateText(row.lease_expires_at)) > Date.now();
  return {
    schemaVersion: LOCAL_COMPUTER_PROTOCOL_VERSION,
    deviceId: String(row.device_id),
    enabled: Boolean(row.enabled),
    online,
    helperVersion: String(row.helper_version),
    ...(row.platform === "android" ? {
      permissions: { accessibility: String(permissions.accessibility || "unknown"), screenCapture: String(permissions.screenCapture || "unknown") },
      supported: permissions.supported === true, locked: permissions.locked !== false,
      foregroundServiceReady: permissions.foregroundServiceReady === true, androidApiLevel: Number(permissions.androidApiLevel || 1),
    } : { permissions: {
      accessibility: String(permissions.accessibility || "unknown"), screenRecording: String(permissions.screenRecording || "unknown"),
    } }),
    activityState: String(row.activity_state),
    ...(commandRunner.success ? { commandRunner: commandRunner.data } : {}),
    lifecycleRevision: Number(row.lifecycle_revision),
    lastSeenAt: dateText(row.last_seen_at),
    leaseExpiresAt: dateText(row.lease_expires_at),
  };
}

function completionReceipt(row: Record<string, unknown>) {
  return {
    schemaVersion: LOCAL_COMPUTER_PROTOCOL_VERSION,
    accepted: true as const,
    commandId: String(row.id),
    outcome: String(row.outcome),
    resultSha256: row.result_sha256 ? String(row.result_sha256) : null,
    completedAt: dateText(row.completed_at),
  };
}

async function appendLocalComputerEvent(input: {
  executionScope: ExecutionScope;
  type: string;
  streamId: string;
  eventId: string;
  payload: Record<string, unknown>;
}) {
  await appendScopedDomainEvent({
    id: input.eventId,
    streamId: input.streamId,
    type: input.type,
    executionScope: input.executionScope,
    payload: input.payload,
  });
}

function digest(parts: readonly string[]) {
  return createHash("sha256").update(parts.join("\0"), "utf8").digest("hex");
}

function toolIdForLocalComputerAction(action: NativeLocalAction, platform: "macos" | "android") {
  if (platform === "android") return `local.android.${action}`;
  return action === "run_command"
    ? "local.macos.command.run"
    : `local.macos.${action}`;
}

function requiredNativeContractVersionForCommand(
  action: NativeLocalAction,
  input: Record<string, unknown>,
  platform: "macos" | "android" = "macos",
) {
  if (platform === "android") return LOCAL_ANDROID_NATIVE_CONTRACT_VERSION;
  if (action === "open_asael") return input.destination === "watches"
    ? LOCAL_COMPUTER_WATCHES_NAVIGATION_CONTRACT_VERSION
    : LOCAL_COMPUTER_ASAEL_NAVIGATION_CONTRACT_VERSION;
  if (
    (action === "key" && localComputerKeyNeedsV52(input.key)) ||
    (action === "list_apps" && (input.includeInstalled !== undefined || input.query !== undefined)) ||
    (action === "activate_app" && input.launchIfNeeded !== undefined) ||
    (action === "run_command" && typeof input.timeoutSeconds === "number" && input.timeoutSeconds > 30)
  ) {
    return LOCAL_COMPUTER_EXTENDED_CONTROLS_CONTRACT_VERSION;
  }
  if (action === "open_url") {
    return LOCAL_COMPUTER_OPEN_URL_CONTRACT_VERSION;
  }
  if (action === "run_command") {
    return LOCAL_COMPUTER_COMMAND_RUNNER_CONTRACT_VERSION;
  }
  if (action === "click" && input.coordinateSpace === "screenshot_pixel") {
    return LOCAL_COMPUTER_SCREENSHOT_COORDINATE_CONTRACT_VERSION;
  }
  if (action === "observe" && input.presentScreenshot === true) {
    return LOCAL_COMPUTER_PRESENT_SCREENSHOT_CONTRACT_VERSION;
  }
  return LOCAL_COMPUTER_NATIVE_CONTRACT_VERSION;
}

function opaque(value: string, name: string, max: number) {
  const normalized = value.trim();
  if (
    !normalized || normalized.length > max ||
    !/^[A-Za-z0-9][A-Za-z0-9._:@/+~-]*$/.test(normalized)
  ) {
    throw new Error(`Local computer ${name} is invalid.`);
  }
  return normalized;
}

function objectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function dateText(value: unknown) {
  const date = value instanceof Date ? value : new Date(String(value));
  if (!Number.isFinite(date.getTime())) throw new Error("Invalid local computer timestamp.");
  return date.toISOString();
}

function delay(milliseconds: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(resolve, milliseconds);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason || new DOMException("Aborted", "AbortError"));
    }, { once: true });
  });
}
