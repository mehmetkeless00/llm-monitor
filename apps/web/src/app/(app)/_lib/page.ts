import "server-only";
import { notFound } from "next/navigation";
import { cache } from "react";
import type { FilterSelect } from "@/components/filter-bar";
import type { AuthContext } from "@/server/auth/context";
import { requireUser } from "@/server/auth/current";
import { can, type Permission } from "@/server/auth/permissions";
import { AppError } from "@/server/lib/errors";
import { listProjects } from "@/server/services/projects";
import { traceFilterOptions } from "@/server/services/traces";

/** A missing record, or one of another workspace, shows the "not found" page. */
export async function orNotFound<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof AppError && error.code === "not_found") notFound();
    throw error;
  }
}

export const allowed = (user: AuthContext, permission: Permission) => can(user.role, permission);

/** Once per request, although several parts of a page need it. */
export const workspaceProjects = cache(async (includeArchived: boolean) => listProjects(await requireUser(), { includeArchived }));

const same = (value: string) => ({ value, label: value });

/** The filter menus of the telemetry pages, in one order everywhere. */
export async function telemetryFilters(user: AuthContext, projectId?: string): Promise<{ selects: FilterSelect[]; tags: string[]; models: string[] }> {
  const [projects, options, all] = await Promise.all([
    workspaceProjects(false),
    orNotFound(traceFilterOptions(user, projectId)),
    // Colours depend on every model, not on the filtered ones.
    projectId ? traceFilterOptions(user) : null,
  ]);
  return {
    tags: options.tags,
    models: (all ?? options).models,
    selects: [
      { param: "project", label: "Project", all: "All projects", options: projects.map(({ id, name }) => ({ value: id, label: name })) },
      { param: "model", label: "Model", all: "All models", options: options.models.map(same) },
      { param: "provider", label: "Provider", all: "All providers", options: options.providers.map(same) },
      { param: "env", label: "Environment", all: "All environments", options: options.environments.map(same) },
    ],
  };
}

/** `?project=` for pages whose records belong to one project. */
export async function chosenProjects(projectId?: string) {
  const projects = await workspaceProjects(false);
  if (!projectId) return { projects, chosen: projects };
  const one = projects.filter((project) => project.id === projectId);
  if (!one.length) notFound();
  return { projects, chosen: one };
}

export const projectSelect = (projects: { id: string; name: string }[]): FilterSelect => ({
  param: "project", label: "Project", all: "All projects", options: projects.map(({ id, name }) => ({ value: id, label: name })),
});
