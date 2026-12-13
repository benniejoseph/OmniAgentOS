/** The session endpoint publishes the canonical AuthUser ID. Match its current
 * email to the request actor before deriving the same owner projection used by
 * the server. This scopes client state; the API still authorizes every read. */
export function sessionWorkspaceOwner(value: unknown): { tenantId: string; actorId: string } | undefined {
  const object = (item: unknown): item is Record<string, unknown> => item !== null && typeof item === "object" && !Array.isArray(item);
  if (!object(value) || value.authenticated !== true || !object(value.context) || !object(value.user) || typeof value.context.tenantId !== "string" || !value.context.tenantId ||
    typeof value.user.id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value.user.id) ||
    typeof value.user.email !== "string" || !value.user.email || value.context.actorId !== value.user.email) return undefined;
  return { tenantId: value.context.tenantId, actorId: `actor:${value.user.id}` };
}
