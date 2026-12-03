import { createHash } from 'node:crypto';
import type { LoadingAdapter } from '@devrev/airsync-sdk';
import axios from 'axios';

import type { AsanaClient } from '@asana/api-client';

import type { LoaderState, ReverseProjectSelection } from './index';

const GID = /^\d+$/;
const PROJECT_VIEWS = '(?:list|board|timeline|calendar|overview|dashboard|workflow|gantt|files|messages)';
const LEGACY_PROJECT_PATH = new RegExp(`^/0/(\\d+)/${PROJECT_VIEWS}/?$`);
const PROJECT_PATH = new RegExp(`^/1/\\d+/project/(\\d+)(?:/${PROJECT_VIEWS})?/?$`);

function getExplicitGid(selection: string): string | undefined {
  if (GID.test(selection)) return selection;
  if (!/^https?:\/\//i.test(selection)) return undefined;

  const url = new URL(selection);
  const match = PROJECT_PATH.exec(url.pathname) ?? LEGACY_PROJECT_PATH.exec(url.pathname);
  if (url.origin !== 'https://app.asana.com' || url.username || url.password || !match) {
    throw new Error('Enter an Asana project URL, project GID, or exact project name in Default reverse-sync project.');
  }
  return match[1];
}

function matchesSelection(saved: ReverseProjectSelection, selection: ReverseProjectSelection): boolean {
  return saved.selectionHash === selection.selectionHash && saved.workspaceGid === selection.workspaceGid;
}

/** Find a unique exact name, retaining only the first match and the next page across continuations. */
async function findNamedProject(adapter: LoadingAdapter<LoaderState>, client: AsanaClient, name: string, selection: ReverseProjectSelection) {
  const { run_id: runId } = adapter.event.payload.event_context;
  const search = adapter.state.defaultProjectSearch;
  const resume = search && runId && search.runId === runId && matchesSelection(search, selection);
  let offset = resume ? search.offset : undefined;
  let projectGid = resume ? search.projectGid : undefined;
  if (!offset && projectGid) return projectGid;
  let canRestart = Boolean(offset);
  const seenOffsets = new Set(offset ? [offset] : []);

  while (!adapter.isTimeout) {
    const response = await client.getProjects({ limit: 100, offset }).catch((error: unknown) => {
      // Asana can expire an offset between invocations. Restart a resumed search at most once.
      if (offset && axios.isAxiosError(error) && error.response?.status === 400) {
        delete adapter.state.defaultProjectSearch;
        if (canRestart) return undefined;
      }
      throw error;
    });
    canRestart = false;
    if (!response) {
      offset = undefined;
      projectGid = undefined;
      seenOffsets.clear();
      continue;
    }

    const { data: page } = response;
    if (!Array.isArray(page?.data)) throw new Error('Asana returned an invalid project list.');
    for (const project of page.data) {
      if (project?.name !== name) continue;
      if (!project.gid || !GID.test(project.gid)) throw new Error('Asana returned an invalid project GID.');
      if (projectGid && projectGid !== project.gid) {
        delete adapter.state.defaultProjectSearch;
        throw new Error('Multiple Asana projects match Default reverse-sync project. Enter the project URL or GID.');
      }
      projectGid = project.gid;
    }

    offset = page.next_page?.offset;
    if (page.next_page && (!offset || seenOffsets.has(offset))) {
      delete adapter.state.defaultProjectSearch;
      throw new Error('Asana returned an invalid project page cursor. Use a project URL or GID.');
    }
    if (offset) seenOffsets.add(offset);
    adapter.state.defaultProjectSearch = { ...selection, runId, offset, projectGid };
    if (!offset) {
      if (projectGid) return projectGid;
      delete adapter.state.defaultProjectSearch;
      throw new Error('Default reverse-sync project was not found in the connected Asana organization.');
    }
  }
  return undefined;
}

/** Resolve the configured destination before a workspace worker creates a top-level task. */
export async function resolveDefaultReverseProject(adapter: LoadingAdapter<LoaderState>, client: AsanaClient): Promise<string | undefined> {
  const value = adapter.event.input_data?.global_values?.default_reverse_sync_project?.trim();
  if (!value) {
    delete adapter.state.defaultReverseProject;
    delete adapter.state.defaultProjectSearch;
    throw new Error('Set Default reverse-sync project before creating tasks in an Asana workspace.');
  }
  const selection = { workspaceGid: client.workspaceId, selectionHash: createHash('sha256').update(value).digest('hex') };
  const saved = adapter.state.defaultReverseProject;
  const cached = saved && matchesSelection(saved, selection);
  const projectGid = cached ? saved.projectGid : getExplicitGid(value) ?? await findNamedProject(adapter, client, value, selection);
  if (adapter.isTimeout) return undefined;
  if (!projectGid || !GID.test(projectGid)) throw new Error('The saved default Asana project GID is invalid. Update Default reverse-sync project.');

  const { data: response } = await client.getReverseSyncProject(projectGid).catch((error: unknown) => {
    if (axios.isAxiosError(error) && [403, 404].includes(error.response?.status ?? 0)) {
      throw new Error('Default reverse-sync project is missing or inaccessible to the Asana service account.');
    }
    throw error;
  });
  const project = response?.data;
  if (project?.gid !== projectGid || project.workspace?.gid !== client.workspaceId) {
    throw new Error('Default reverse-sync project must belong to the connected Asana organization.');
  }
  if (project.archived !== false) throw new Error('Default reverse-sync project must be an active Asana project.');
  if (adapter.isTimeout) return undefined;

  delete adapter.state.defaultProjectSearch;
  if (!cached) {
    adapter.state.defaultReverseProject = { ...selection, projectGid };
    try {
      // Save the selected GID before creating a task so retries cannot resolve the name to a different project.
      await adapter.postState();
    } catch (error) {
      adapter.state.defaultReverseProject = saved;
      throw error;
    }
  }
  return adapter.isTimeout ? undefined : projectGid;
}
