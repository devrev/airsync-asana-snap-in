import { ErrorRecord, EventType, ExtractionAdapter, SyncMapperRecordTargetType, SyncMode } from '@devrev/airsync-sdk';
import axios from 'axios';

import { AsanaClient } from '@asana/api-client';
import { ItemType, LinkType, MAX_SUBTASK_DEPTH, StoryType } from '@asana/constants';
import {
  normalizeAsanaGroup,
  normalizeAsanaGroupMembership,
  normalizeAsanaTag,
  normalizeAsanaUser,
} from '@asana/data-normalization';
import type { AsanaAttachment, AsanaLink, AsanaStory, AsanaTask } from '@asana/types';
import { describeAsanaError } from '@utils/asana-errors';
import {
  extractAttachmentGidFromCommentText,
  extractAttachmentsFromTask,
  extractInlineAttachmentGids,
  stripAssetUrlsFromText,
} from '@utils/attachment-helpers';
import { forgetWorkspaceRecord, pruneWorkspaceRecordCheckpoints, pushWorkspaceRecords } from '@utils/incremental-records';
import { policyGroupKey } from '@utils/policy-replay';
import { serializeError } from '@utils/serialize-error';

import { ExtractorState, initialState, TaskTraversalFrame } from '../functions/extraction/index';

export interface ExtractListResponse {
  delay?: number;
  error?: ErrorRecord;
}

export interface TaskExtractionBuffer {
  tasks: AsanaTask[];
  subtasks: AsanaTask[];
  comments: AsanaStory[];
  attachments: AsanaAttachment[];
  links: AsanaLink[];
}

/** Initialize extraction state based on sync mode (initial vs incremental). */
export function prepareStateForExtraction(adapter: ExtractionAdapter<ExtractorState>): void {
  if (adapter.event.payload.event_type !== EventType.StartExtractingData) {
    return;
  }

  const { extract_from, extract_to, mode } = adapter.event.payload.event_context;
  pruneWorkspaceRecordCheckpoints(adapter.state);

  if (mode === SyncMode.INCREMENTAL) {
    adapter.state.users = { ...initialState.users };
    adapter.state.tasks = { ...initialState.tasks };
    adapter.state.attachments = { ...initialState.attachments };
    adapter.state.comments = { ...initialState.comments };
    adapter.state.tags = { ...initialState.tags };
    adapter.state.subtasks = { ...initialState.subtasks };
    adapter.state.links = { ...initialState.links };
    adapter.state.groups = { ...initialState.groups };
    adapter.state.group_memberships = { ...initialState.group_memberships };
    adapter.state.access_rules = { ...initialState.access_rules };
  }

  console.log(
    `${mode === SyncMode.INCREMENTAL ? 'Incremental' : 'Initial'} sync: ` +
      `extracting${extract_from ? ` from ${extract_from}` : ''}${extract_to ? ` to ${extract_to}` : ''}.`
  );
}

/** Handle extraction errors, returning a delay for 429s or an error record otherwise. */
export function handleExtractionError(error: unknown): ExtractListResponse {
  const failure = describeAsanaError(error, 'request');
  if (failure.status === 'delay') return { delay: failure.delaySeconds };
  if (axios.isAxiosError(error) && error.response?.status === 429) return { error: failure.error };

  const errorMessage = `Error while extracting data: ${serializeError(error)}`;
  return { error: { ...failure.error, message: errorMessage } };
}

/** Asana offset tokens expire after a while, so a token saved in state can be dead by the next invocation. */
export function isExpiredPaginationTokenError(error: unknown): boolean {
  if (!axios.isAxiosError(error) || error.response?.status !== 400) return false;
  const errors: { message?: string }[] = error.response.data?.errors ?? [];
  return errors.some((e) => /pagination token has expired/i.test(e.message ?? ''));
}

/** Fetch a page; if the saved offset expired, call onExpired to reset progress and fetch the first page instead. */
async function fetchPageRecoveringExpiredOffset<T>(
  offset: string,
  fetchPage: (offset: string) => Promise<T>,
  onExpired: () => void
): Promise<T> {
  try {
    return await fetchPage(offset);
  } catch (error) {
    if (!offset || !isExpiredPaginationTokenError(error)) throw error;
    console.warn('Saved pagination offset has expired. Restarting listing from the first page.');
    onExpired();
    return fetchPage('');
  }
}

/** Extract all workspace users from Asana with pagination and timeout support. */
export async function extractUsers(asanaClient: AsanaClient, adapter: ExtractionAdapter<ExtractorState>): Promise<void> {
  let offset = adapter.state.users.offset;

  do {
    if (adapter.isTimeout) {
      console.log('Timeout detected, stopping users extraction.');
      return;
    }

    const response = await fetchPageRecoveringExpiredOffset(
      offset,
      (o) => asanaClient.getUsersForWorkspace({ ...(o ? { offset: o } : {}) }),
      () => (adapter.state.users.offset = '')
    );

    const users = response.data?.data || [];
    adapter.state.users.total += await pushWorkspaceRecords(adapter, ItemType.USERS, users.map(normalizeAsanaUser));

    offset = response.data?.next_page?.offset || '';
    adapter.state.users.offset = offset;
  } while (offset);

  console.log(`Users extraction: completed. Extracted ${adapter.state.users.total} workspace users.`);
}

/** Extract all workspace tags from Asana with pagination and timeout support. */
export async function extractTags(asanaClient: AsanaClient, adapter: ExtractionAdapter<ExtractorState>): Promise<void> {
  do {
    if (adapter.isTimeout) {
      console.log('Timeout detected, stopping tags extraction.');
      return;
    }

    const response = await fetchPageRecoveringExpiredOffset(
      adapter.state.tags.offset,
      (o) => asanaClient.getTagsForWorkspace({ ...(o && { offset: o }) }),
      () => (adapter.state.tags.offset = '')
    );
    const tags = response.data?.data || [];
    adapter.state.tags.total += await pushWorkspaceRecords(adapter, ItemType.TAGS, tags.map(normalizeAsanaTag));
    adapter.state.tags.offset = response.data?.next_page?.offset || '';

  } while (adapter.state.tags.offset);

  console.log(`Tags extraction: completed. Extracted ${adapter.state.tags.total} workspace tags.`);
}

/** Extract all workspace teams as DevRev groups, and their memberships. */
export async function extractGroups(
  asanaClient: AsanaClient,
  adapter: ExtractionAdapter<ExtractorState>
): Promise<void> {
  let offset = adapter.state.groups.offset;

  do {
    if (adapter.isTimeout) {
      console.log('Timeout detected, stopping groups extraction.');
      return;
    }

    const response = await fetchPageRecoveringExpiredOffset(
      offset,
      (o) => asanaClient.getTeamsForWorkspace({ ...(o ? { offset: o } : {}) }),
      () => {
        adapter.state.groups.offset = '';
        adapter.state.groups.lastExtractedTeamIndex = -1;
      }
    );

    const teams = response.data?.data || [];
    for (let index = (adapter.state.groups.lastExtractedTeamIndex ?? -1) + 1; index < teams.length; index++) {
      const team = teams[index];
      if (adapter.isTimeout) {
        console.log('Timeout detected during team processing.');
        return;
      }

      if (!team.gid) {
        adapter.state.groups.lastExtractedTeamIndex = index;
        continue;
      }

      const groupItem = normalizeAsanaGroup(team.gid, team.name ?? `Team ${team.gid}`, (team as unknown as { description?: string }).description);
      const includeMemberships = adapter.shouldExtract(ItemType.GROUP_MEMBERSHIPS);
      const teamUserGids = includeMemberships
        ? await fetchTeamMemberUserGids(team.gid, asanaClient, () => adapter.isTimeout) : [];
      if (!teamUserGids) return;

      const groupsEmitted = await pushWorkspaceRecords(adapter, ItemType.GROUPS, [groupItem]);
      adapter.state.groups.total += groupsEmitted;
      const membershipItem = normalizeAsanaGroupMembership(team.gid, [...new Set(teamUserGids)].sort());

      // The loader may recreate a missing DevRev group when it processes this row.
      // Invalidate dependents even when their record types are out of scope.
      if (groupsEmitted && adapter.state.lastEmittedAccessRules?.groupKeys?.includes(policyGroupKey(team.gid))) {
        delete adapter.state.lastEmittedAccessRules;
      }
      if (groupsEmitted || (includeMemberships && !teamUserGids.length)) {
        forgetWorkspaceRecord(adapter.state, ItemType.GROUP_MEMBERSHIPS, membershipItem.id);
      }
      if (teamUserGids.length) {
        adapter.state.group_memberships.total += await pushWorkspaceRecords(adapter, ItemType.GROUP_MEMBERSHIPS, [membershipItem]);
      }
      adapter.state.groups.lastExtractedTeamIndex = index;
    }

    offset = response.data?.next_page?.offset || '';
    adapter.state.groups.offset = offset;
    adapter.state.groups.lastExtractedTeamIndex = -1;

    console.log(`Groups extraction: page completed. Extracted ${teams.length} teams.`);
  } while (offset);

  console.log(
    `Groups extraction: completed. Extracted ${adapter.state.groups.total} groups, ${adapter.state.group_memberships.total} group memberships.`
  );
}

/**
 * Fetch all team memberships for a given team with pagination.
 * Returns the list of user GIDs in the team.
 */
export async function fetchTeamMemberUserGids(
  teamGid: string,
  asanaClient: AsanaClient,
  isTimeout: () => boolean = () => false
): Promise<string[] | undefined> {
  const userGids: string[] = [];
  let offset = '';

  do {
    if (isTimeout()) return;
    const response = await asanaClient.getTeamMembershipsForTeam(teamGid, {
      ...(offset ? { offset } : {}),
    });
    if (isTimeout()) return;
    const page = response.data?.data;
    if (!Array.isArray(page)) throw new Error('Asana returned an invalid team memberships page.');
    for (const membership of page) {
      if (membership.user?.gid) {
        userGids.push(membership.user.gid);
      }
    }
    const nextPage = response.data?.next_page;
    if (nextPage != null && (typeof nextPage.offset !== 'string' || !nextPage.offset)) {
      throw new Error('Asana returned an invalid team membership pagination offset.');
    }
    offset = nextPage?.offset ?? '';
  } while (offset);

  return userGids;
}

/**
 * Drop attachments that the sync mapper already links to a DevRev artifact.
 *
 * Files loaded during a reverse sync get a fresh Asana `created_at`, so the incremental window keeps
 * re-importing them as new artifacts. No `external_versions` baseline is written, so the mapper
 * record is the only marker that DevRev already holds the file.
 */
export async function filterAlreadyMappedAttachments(
  attachments: AsanaAttachment[],
  adapter: ExtractionAdapter<ExtractorState>
): Promise<AsanaAttachment[]> {
  const syncUnit = adapter.event.payload.event_context.sync_unit;
  const kept: AsanaAttachment[] = [];

  for (const attachment of attachments) {
    if (!attachment.gid) {
      kept.push(attachment);
      continue;
    }

    const response = await adapter.mappers.getByExternalId({
      sync_unit: syncUnit,
      external_id: attachment.gid,
      target_type: SyncMapperRecordTargetType.ARTIFACT,
    });

    if (response?.sync_mapper_record) {
      console.log(
        `Attachment extraction: skipping ${attachment.gid} ("${attachment.name}") — ` +
          `already mapped to a DevRev artifact.`
      );
      continue;
    }

    kept.push(attachment);
  }

  return kept;
}

/** Fetch all comments for a given task, filtering to comment-type stories. */
export async function fetchCommentsForTask(taskGid: string, asanaClient: AsanaClient): Promise<AsanaStory[]> {
  const comments: AsanaStory[] = [];
  let storiesOffset = '';

  do {
    const storiesResponse = await asanaClient.getStoriesForTask(taskGid, {
      ...(storiesOffset && { offset: storiesOffset }),
    });
    const stories = storiesResponse.data?.data || [];

    for (const story of stories) {
      if (story.type === StoryType.COMMENT) {
        comments.push(story);
      }
    }

    storiesOffset = storiesResponse.data?.next_page?.offset || '';
  } while (storiesOffset);

  return comments;
}

/** Fetch all subtasks for a given task with pagination. */
export async function fetchAllSubtasks(taskGid: string, asanaClient: AsanaClient): Promise<AsanaTask[]> {
  const subtasks: AsanaTask[] = [];
  let offset = '';

  do {
    const response = await asanaClient.getSubtasksForTask(taskGid, {
      ...(offset && { offset }),
    });
    const fetchedSubtasks = response.data?.data || [];
    subtasks.push(...fetchedSubtasks);
    offset = response.data?.next_page?.offset || '';
  } while (offset);

  return subtasks;
}

function taskIsWithinWindow(task: AsanaTask, extractFrom?: string, extractTo?: string): boolean {
  const { created_at: createdAt, modified_at: modifiedAt } = task;
  if (extractFrom && createdAt && modifiedAt && createdAt < extractFrom && modifiedAt < extractFrom) return false;
  if (extractTo && createdAt && modifiedAt && createdAt > extractTo && modifiedAt > extractTo) return false;
  return true;
}

interface TaskTraversalProgress {
  frames: TaskTraversalFrame[];
  flush: () => Promise<void>;
  parentGid?: string;
}

function scopeTask(task: AsanaTask, projectId: string, taskFieldIds?: string[]): AsanaTask {
  return {
    ...task,
    memberships: task.memberships?.filter((membership) => membership.project?.gid === projectId),
    ...(taskFieldIds && { custom_fields: task.custom_fields?.filter((field) => !!field.gid && taskFieldIds.includes(field.gid)) }),
  };
}

async function extractTaskRecord(
  task: AsanaTask,
  asanaClient: AsanaClient,
  projectId: string,
  buffer: TaskExtractionBuffer,
  adapter: ExtractionAdapter<ExtractorState>,
  depth: number,
  extractFrom?: string,
  extractTo?: string,
  parentGid?: string
): Promise<void> {
  const includeTask = taskIsWithinWindow(task, depth === 0 && !adapter.shouldExtract(ItemType.SUBTASKS) ? undefined : extractFrom, extractTo);
  const scopedTask = depth === 0 ? scopeTask(task, projectId, adapter.state?.taskFieldIds) : {
    ...task,
    ...(adapter.state?.taskFieldIds && { custom_fields: task.custom_fields?.filter((field) => !!field.gid && adapter.state.taskFieldIds!.includes(field.gid)) }),
  };
  if (includeTask) {
    if (depth === 0) {
      buffer.tasks.push(scopedTask);
    } else {
      buffer.subtasks.push(scopedTask);
    }
  }

  // SDK 2.3 preserves this platform field but does not include it in its scope type.
  const scope: Record<string, { extract: boolean; extract_attachments?: boolean }> = adapter.extractionScope;
  const taskType = depth === 0 ? ItemType.TASKS : ItemType.SUBTASKS;
  const legacyAttachmentScope = adapter.shouldExtract(ItemType.ATTACHMENTS);
  const includeTaskAttachments = (scope[taskType]?.extract_attachments ?? legacyAttachmentScope) === true;
  const includeCommentAttachments = (scope[ItemType.COMMENTS]?.extract_attachments ?? legacyAttachmentScope) === true;
  const includeComments = adapter.shouldExtract(ItemType.COMMENTS);

  const attachmentsInWindow = includeTaskAttachments || includeCommentAttachments
    ? (task.attachments ?? []).filter(({ download_url, created_at }) => {
      if (!download_url) return false;
      if (extractFrom && !(created_at && created_at >= extractFrom)) return false;
      if (extractTo && created_at && created_at > extractTo) return false;
      return true;
    })
    : [];
  // Asana updates the owning task's modified_at when it creates a story.
  const taskModifiedBeforeWindow = extractFrom && task.modified_at &&
    Date.parse(task.modified_at) < Date.parse(extractFrom);

  // In-window files can still require stories to resolve their comment owner.
  if ((includeComments && !taskModifiedBeforeWindow) || attachmentsInWindow.length > 0) {
    const comments = await fetchCommentsForTask(task.gid ?? '', asanaClient);
    const inlineAttachmentGids = extractInlineAttachmentGids(task.html_notes);

    // attachment GID -> owning comment GID, so comment attachments re-parent to the comment not the
    // task. attachmentCommentGids: comments to extract even when they have no text body.
    const attachmentToCommentMap = new Map<string, string>();
    const attachmentCommentGids = new Set<string>();

    for (const comment of comments) {
      const commentInlineGids = extractInlineAttachmentGids(comment.html_text);
      for (const gid of commentInlineGids) {
        inlineAttachmentGids.add(gid);
      }

      if (!comment.gid) continue;

      // story.attachments links files/images posted in a comment to that comment.
      for (const att of comment.attachments ?? []) {
        if (att.gid) {
          attachmentToCommentMap.set(att.gid, comment.gid);
          attachmentCommentGids.add(comment.gid);
        }
      }

      const attachmentGid = extractAttachmentGidFromCommentText(comment.text);
      if (attachmentGid && commentInlineGids.has(attachmentGid)) {
        attachmentToCommentMap.set(attachmentGid, comment.gid);
        attachmentCommentGids.add(comment.gid);
      }
    }

    if (attachmentsInWindow.length > 0) {
      const attachments = extractAttachmentsFromTask(
        { ...task, attachments: attachmentsInWindow },
        inlineAttachmentGids,
        attachmentToCommentMap
      );
      const filteredAttachments = attachments.filter((attachment) => {
        const ownedByComment = attachmentToCommentMap.has(attachment.gid ?? '');
        return ownedByComment ? includeCommentAttachments : includeTaskAttachments;
      });

      // Incremental only: an initial sync has no mappings, so every lookup would be missing.
      const newAttachments = extractFrom
        ? await filterAlreadyMappedAttachments(filteredAttachments, adapter)
        : filteredAttachments;

      if (newAttachments.length > 0) {
        buffer.attachments.push(...newAttachments);
      }
    }

    if (includeComments) {
      const filteredComments = comments.filter((comment) => {
        if (comment.gid && attachmentCommentGids.has(comment.gid)) {
          const createdAt = comment.created_at;
          if (extractFrom && !(createdAt && createdAt >= extractFrom)) return false;
          if (extractTo && createdAt && createdAt > extractTo) return false;
          return true;
        }

        if (extractAttachmentGidFromCommentText(comment.text)) {
          return false;
        }

        // Skip comments where stripping asset URLs leaves no text content
        const strippedText = stripAssetUrlsFromText(comment.text);
        if (!strippedText) {
          return false;
        }

        const createdAt = comment.created_at;
        if (extractFrom && !(createdAt && createdAt >= extractFrom)) return false;
        if (extractTo && createdAt && createdAt > extractTo) return false;
        return true;
      });

      if (filteredComments.length > 0) {
        buffer.comments.push(...filteredComments);
      }
    }
  }

  if (includeTask && adapter.shouldExtract(ItemType.LINKS) && depth === 0 && task.dependencies && Array.isArray(task.dependencies)) {
    const dependencyLinks: AsanaLink[] = task.dependencies
      .filter((dependency) => dependency.gid)
      .map((dependency) => ({
        source_gid: task.gid ?? '',
        target_gid: dependency.gid ?? '',
        link_type: LinkType.IS_DEPENDENT_ON,
      }));

    if (dependencyLinks.length > 0) {
      buffer.links.push(...dependencyLinks);
    }
  }

  if (includeTask && depth > 0 && parentGid && adapter.shouldExtract(ItemType.LINKS)) {
    buffer.links.push({ source_gid: parentGid, target_gid: task.gid ?? '', link_type: LinkType.IS_PARENT_OF });
  }
}

export async function extractTaskWithSubtasks(
  task: AsanaTask,
  asanaClient: AsanaClient,
  projectId: string,
  buffer: TaskExtractionBuffer,
  adapter: ExtractionAdapter<ExtractorState>,
  depth: number = 0,
  extractFrom?: string,
  extractTo?: string,
  progress?: TaskTraversalProgress
): Promise<boolean> {
  if (adapter.isTimeout) return false;
  const frames = progress?.frames;
  if (frames && frames[depth]?.taskGid !== (task.gid ?? '')) {
    frames.splice(depth, frames.length, { taskGid: task.gid ?? '', extracted: false, offset: '', lastExtractedSubtaskIndex: -1 });
  }
  const frame = frames?.[depth];
  if (!frame?.extracted) {
    await extractTaskRecord(task, asanaClient, projectId, buffer, adapter, depth, extractFrom, extractTo, progress?.parentGid);
    await progress?.flush();
    if (frame) frame.extracted = true;
  }

  if (adapter.shouldExtract(ItemType.SUBTASKS) && task.num_subtasks && task.num_subtasks > 0) {
    if (depth < MAX_SUBTASK_DEPTH) {
      let offset = frame?.offset ?? '';
      do {
        if (adapter.isTimeout) return false;
        const response = await fetchPageRecoveringExpiredOffset(
          offset,
          (o) => asanaClient.getSubtasksForTask(task.gid ?? '', { ...(o && { offset: o }) }),
          () => {
            offset = '';
            if (frame) { frame.offset = ''; frame.lastExtractedSubtaskIndex = -1; }
            frames?.splice(depth + 1);
          }
        );
        const subtasks = response.data?.data ?? [];
        for (let index = (frame?.lastExtractedSubtaskIndex ?? -1) + 1; index < subtasks.length; index++) {
          if (adapter.isTimeout) return false;
          const subtask = subtasks[index];
          if (!progress && taskIsWithinWindow(subtask, extractFrom, extractTo) && adapter.shouldExtract(ItemType.LINKS)) {
            buffer.links.push({ source_gid: task.gid ?? '', target_gid: subtask.gid ?? '', link_type: LinkType.IS_PARENT_OF });
          }
          const completed = await extractTaskWithSubtasks(subtask, asanaClient, projectId, buffer, adapter, depth + 1,
            extractFrom, extractTo, progress && { ...progress, parentGid: task.gid });
          if (!completed) return false;
          if (frame) frame.lastExtractedSubtaskIndex = index;
        }
        offset = response.data?.next_page?.offset || '';
        if (frame) { frame.offset = offset; frame.lastExtractedSubtaskIndex = -1; }
      } while (offset);
    } else {
      console.warn(
        `Subtask extraction: Task ${task.gid} has ${task.num_subtasks} subtasks at depth ${depth + 1} ` +
          `which exceeds max depth of ${MAX_SUBTASK_DEPTH}. Skipping deeper subtasks.`
      );
    }
  }
  frames?.splice(depth);
  return true;
}

async function extractAssociationChanges(asanaClient: AsanaClient, adapter: ExtractionAdapter<ExtractorState>, extractFrom: string, extractTo?: string): Promise<void> {
  const state = adapter.state.tasks.associations ??= { offset: '', completed: false };
  while (!state.completed && !adapter.isTimeout) {
    const response = await fetchPageRecoveringExpiredOffset(state.offset,
      (offset) => asanaClient.getTasks({ modified_since: extractFrom, ...(offset && { offset }) }),
      () => { state.offset = ''; });
    // Asana includes association changes in modified_since without updating modified_at.
    const tasks = (response.data?.data ?? [])
      .filter((task) => !taskIsWithinWindow(task, extractFrom) && taskIsWithinWindow(task, undefined, extractTo))
      .map((task) => ({ ...scopeTask(task, asanaClient.projectId, adapter.state.taskFieldIds),
        item_url_field: `https://app.asana.com/0/${asanaClient.projectId}/${task.gid}` }));
    if (tasks.length) {
      await adapter.getRepo(ItemType.TASKS)?.push(tasks);
      adapter.state.tasks.total += tasks.length;
      const links = tasks.flatMap((task) => (task.dependencies ?? []).filter((dependency) => dependency.gid).map((dependency) => ({
        source_gid: task.gid ?? '', target_gid: dependency.gid ?? '', link_type: LinkType.IS_DEPENDENT_ON,
      })));
      if (links.length && adapter.shouldExtract(ItemType.LINKS)) {
        await adapter.getRepo(ItemType.LINKS)?.push(links);
        adapter.state.links.total += links.length;
      }
    }
    state.offset = response.data?.next_page?.offset || '';
    state.completed = !state.offset;
  }
}

/** Extract all project tasks and their subtrees (subtasks, comments, attachments, links). */
export async function extractTasks(asanaClient: AsanaClient, adapter: ExtractionAdapter<ExtractorState>): Promise<void> {
  const { extract_from: extractFrom, extract_to: extractTo } = adapter.event.payload.event_context;
  const taskModifiedSince = !adapter.shouldExtract(ItemType.SUBTASKS) ? extractFrom : undefined;
  if (extractFrom && adapter.shouldExtract(ItemType.SUBTASKS)) {
    await extractAssociationChanges(asanaClient, adapter, extractFrom, extractTo);
  }

  do {
    if (adapter.isTimeout) {
      console.log('Timeout detected, stopping tasks extraction.');
      return;
    }

    const beforeTasks = adapter.state.tasks.total;
    const beforeSubtasks = adapter.state.subtasks.total;
    const beforeLinks = adapter.state.links.total;
    const beforeAttachments = adapter.state.attachments.total;
    const beforeComments = adapter.state.comments.total;

    const response = await fetchPageRecoveringExpiredOffset(
      adapter.state.tasks.offset,
      (o) => asanaClient.getTasks({ ...(o && { offset: o }), ...(taskModifiedSince && { modified_since: taskModifiedSince }) }),
      () => {
        adapter.state.tasks.offset = '';
        adapter.state.tasks.lastExtractedTaskIndex = -1;
        delete adapter.state.tasks.traversal;
      }
    );

    const projectTasks: AsanaTask[] = (response.data?.data || []).map((task) => ({
      ...task,
      item_url_field: `https://app.asana.com/0/${asanaClient.projectId}/${task.gid}`,
    }));

    const startIndex = adapter.state.tasks.lastExtractedTaskIndex + 1;

    for (let i = startIndex; i < projectTasks.length; i++) {
      const buffer: TaskExtractionBuffer = {
        tasks: [],
        subtasks: [],
        comments: [],
        attachments: [],
        links: [],
      };

      const flush = async () => {
        for (const type of [ItemType.TASKS, ItemType.SUBTASKS, ItemType.COMMENTS, ItemType.ATTACHMENTS, ItemType.LINKS] as const) {
          const items = buffer[type];
          if (items.length) {
            await adapter.getRepo(type)?.push(items);
            adapter.state[type].total += items.length;
            buffer[type] = [];
          }
        }
      };
      const completed = await extractTaskWithSubtasks(projectTasks[i], asanaClient, asanaClient.projectId, buffer, adapter,
        0, extractFrom, extractTo, { frames: adapter.state.tasks.traversal ??= [], flush });
      if (!completed) return;
      delete adapter.state.tasks.traversal;

      adapter.state.tasks.lastExtractedTaskIndex = i;

      if (adapter.isTimeout) {
        console.log('Timeout detected after completing task, stopping extraction.');
        return;
      }
    }

    console.log(
      `Tasks extraction: page completed. ` +
        `Extracted ${adapter.state.tasks.total - beforeTasks} tasks, ` +
        `${adapter.state.subtasks.total - beforeSubtasks} subtasks, ` +
        `${adapter.state.links.total - beforeLinks} links, ` +
        `${adapter.state.attachments.total - beforeAttachments} attachments, ` +
        `${adapter.state.comments.total - beforeComments} comments.`
    );

    adapter.state.tasks.lastExtractedTaskIndex = -1;
    adapter.state.tasks.offset = response.data?.next_page?.offset || '';
  } while (adapter.state.tasks.offset);
}
