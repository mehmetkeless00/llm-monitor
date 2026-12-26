import type { role } from "../db/schema";

export type Role = (typeof role.enumValues)[number];

/**
 * read:    see telemetry, prompts, evaluations and alerts
 * write:   change prompts, datasets, evaluations and alert rules
 * manage:  projects, environments, API keys, prices, retention, budgets
 * members: people and their roles
 */
export type Permission = "read" | "write" | "manage" | "members";

const GRANTS: Record<Role, readonly Permission[]> = {
  viewer: ["read"],
  member: ["read", "write"],
  admin: ["read", "write", "manage"],
  owner: ["read", "write", "manage", "members"],
};

export const can = (role: Role, permission: Permission): boolean => GRANTS[role].includes(permission);
