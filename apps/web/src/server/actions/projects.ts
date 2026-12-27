"use server";

import type { z } from "zod";
import { requireUser } from "../auth/current";
import { runAction } from "../lib/action";
import * as projects from "../services/projects";

export async function createProjectAction(input: z.input<typeof projects.createProjectSchema>) {
  return runAction("project-create", async () => {
    const { id } = await projects.createProject(await requireUser(), input);
    return { id };
  });
}

export async function updateProjectAction(projectId: string, input: z.input<typeof projects.updateProjectSchema>) {
  return runAction("project-update", async () => void (await projects.updateProject(await requireUser(), projectId, input)));
}

export async function archiveProjectAction(projectId: string, archived: boolean) {
  return runAction("project-archive", async () => {
    const user = await requireUser();
    await (archived ? projects.archiveProject(user, projectId) : projects.restoreProject(user, projectId));
  });
}

export async function addEnvironmentAction(projectId: string, name: string) {
  return runAction("environment-add", async () => void (await projects.addEnvironment(await requireUser(), projectId, { name })));
}

export async function removeEnvironmentAction(projectId: string, environmentId: string) {
  return runAction("environment-remove", async () => projects.removeEnvironment(await requireUser(), projectId, environmentId));
}
