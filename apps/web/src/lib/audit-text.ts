import type { JsonObject } from "@/server/db/schema";

const ACTIONS: Record<string, string> = {
  "session.started": "Signed in",
  "workspace.created": "Created workspace",
  "alert_rule.created": "Created alert rule",
  "alert_rule.updated": "Changed alert rule",
  "alert_rule.deleted": "Deleted alert rule",
  "evaluation.queued": "Queued evaluation run",
  "project.created": "Created project",
  "project.updated": "Changed project settings",
  "project.archived": "Archived project",
  "project.restored": "Restored project",
  "environment.added": "Added environment",
  "environment.removed": "Removed environment",
  "api_key.created": "Created API key",
  "api_key.rotated": "Rotated API key",
  "api_key.revoked": "Revoked API key",
  "member.added": "Added member",
  "member.role_changed": "Changed role",
  "member.removed": "Removed member",
  "member.password_reset": "Set a member's password",
  "member.password_changed": "Changed own password",
  "price.added": "Added price",
  "price.repriced": "Priced unpriced calls",
  "prompt.created": "Created prompt",
  "prompt.published": "Published prompt version",
  "prompt.archived": "Archived prompt version",
  "dataset.deleted": "Deleted dataset",
  "evaluation.deleted": "Deleted evaluation run",
};

export const auditAction = (action: string) => ACTIONS[action] ?? action;

/** `name: Search, environment: production`. Details hold no secrets. */
export const auditDetail = (detail: JsonObject) =>
  Object.entries(detail)
    .map(([key, value]) => `${key.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()}: ${typeof value === "string" ? value : JSON.stringify(value)}`)
    .join(", ");
