import { createHash } from 'node:crypto';
import { ExtractionAdapter } from '@devrev/airsync-sdk';

import { AsanaClient } from '@asana/api-client';
import { AccessLevel, ItemType } from '@asana/constants';
import { normalizeAsanaAccessRule } from '@asana/data-normalization';
import type { AsanaAccessRulePrivilege, ListResponse } from '@asana/types';
import { isExpiredPaginationTokenError } from '@utils/data-helpers';
import { isOrdinaryIncrementalSync, refreshIntervalMs } from '@utils/incremental-records';
import { policyGroupKey, wasPolicyApplied } from '@utils/policy-replay';

import type { ExtractorState } from '../functions/extraction/index';

const ACCESS_LEVEL_PRIVILEGES: Record<string, AsanaAccessRulePrivilege[]> = {
  [AccessLevel.ADMIN]: ['create', 'read', 'update', 'delete'],
  [AccessLevel.EDITOR]: ['create', 'read', 'update', 'delete'],
  [AccessLevel.COMMENTER]: ['read'],
  [AccessLevel.VIEWER]: ['read'],
};

type PrivacySetting = 'public_to_workspace' | 'private_to_team' | 'private';
type PermissionStage = 'project memberships' | 'workspace users' | 'workspace teams';
type PermissionGrant = { type: 'user' | 'team'; id: string; level: string };

export interface PermissionScan {
  runId: string;
  privacy: PrivacySetting;
  stage: PermissionStage | 'complete';
  offset?: string;
  artifactIds: string[];
}

function parsePage<T>(
  data: ListResponse<T>,
  stage: PermissionStage,
  toGrant: (value: T) => PermissionGrant
): { grants: PermissionGrant[]; nextOffset?: string } {
  if (!Array.isArray(data?.data)) throw new Error(`Asana returned an invalid ${stage} page.`);
  const next = data.next_page;
  if (next != null && (typeof next.offset !== 'string' || !next.offset)) {
    throw new Error(`Asana returned an invalid ${stage} pagination offset.`);
  }
  return { grants: data.data.map(toGrant), nextOffset: next?.offset };
}

async function readPermissionPage(client: AsanaClient, stage: PermissionStage, offset?: string) {
  const params = offset ? { offset } : {};
  if (stage === 'project memberships') {
    const { data } = await client.getProjectMembershipsForProject(params);
    return parsePage(data, stage, (membership) => {
      const { access_level: level, member } = membership ?? {};
      const { gid: id, resource_type: type } = member ?? {};
      if (typeof id !== 'string' || !id || (type !== 'team' && type !== 'user')) {
        throw new Error('Asana returned a missing or unsupported project membership principal.');
      }
      if (!level || !Object.values(AccessLevel).includes(level)) {
        throw new Error('Asana returned a missing or unsupported project membership access level.');
      }
      return { type, id, level };
    });
  }

  const users = stage === 'workspace users';
  const { data } = users ? await client.getUsersForWorkspace(params) : await client.getTeamsForWorkspace(params);
  return parsePage<{ gid?: string }>(data, stage, (principal) => {
    if (typeof principal?.gid !== 'string' || !principal.gid) {
      throw new Error(`Asana returned a ${users ? 'workspace user' : 'workspace team'} without a GID.`);
    }
    return { type: users ? 'user' : 'team', id: principal.gid, level: AccessLevel.VIEWER };
  });
}

function nextPermissionStage(scan: PermissionScan): PermissionScan['stage'] {
  if (scan.stage === 'project memberships' && scan.privacy === 'public_to_workspace') return 'workspace users';
  if (scan.stage === 'workspace users') return 'workspace teams';
  return 'complete';
}

/**
 * Extract permissions from Asana project memberships and convert them into
 * DevRev authorization policy records. Groups and group memberships are
 * extracted separately in extractGroups().
 *
 * Flow:
 * 1. Fetch project privacy setting
 * 2. Fetch all project memberships (users and teams with access levels)
 * 3. For public_to_workspace projects: add all workspace users as viewers
 * 4. Create one access_rules record per distinct access level
 */
export async function extractPermissions(
  asanaClient: AsanaClient,
  adapter: ExtractionAdapter<ExtractorState>
): Promise<void> {
  if (adapter.state.access_rules.completed) {
    console.log('Permissions extraction already completed, skipping.');
    return;
  }

  console.log('Starting permissions extraction...');

  const projectResponse = await asanaClient.getProject();
  if (adapter.isTimeout) return;
  const privacySetting = projectResponse.data?.data?.privacy_setting;
  if (privacySetting !== 'public_to_workspace' && privacySetting !== 'private_to_team' && privacySetting !== 'private') {
    throw new Error('Asana returned a missing or unsupported project privacy setting.');
  }
  console.log(`Project privacy setting: ${privacySetting}`);

  const accessRules = adapter.state.access_rules;
  const runId = adapter.event.payload.event_context.run_id;
  const startScan = (): PermissionScan => ({ runId, privacy: privacySetting, stage: 'project memberships', artifactIds: [] });
  const saved = accessRules.scan;
  let scan = saved?.runId === runId && saved?.privacy === privacySetting ? { ...saved } : startScan();
  let pendingGrants: PermissionGrant[] = [];
  let restarted = false;
  try {
    while (!adapter.isTimeout && scan.stage !== 'complete') {
      try {
        const page = await readPermissionPage(asanaClient, scan.stage, scan.offset);
        // A request that finishes during soft timeout still yielded a complete page.
        pendingGrants.push(...page.grants);
        scan.offset = page.nextOffset;
        if (!scan.offset) scan.stage = nextPermissionStage(scan);
      } catch (error) {
        if (!scan.offset || restarted || !isExpiredPaginationTokenError(error)) throw error;
        console.warn('Saved permission pagination offset expired. Restarting the snapshot.');
        scan = startScan();
        pendingGrants = [];
        restarted = true;
      }
    }
    if (adapter.isTimeout) return;

    const accessLevelUsers: Record<string, Set<string>> = {};
    const accessLevelGroups: Record<string, Set<string>> = {};
    const collect = (grants: PermissionGrant[]) => {
      for (const { id, type, level } of grants) {
        const target = type === 'team' ? accessLevelGroups : accessLevelUsers;
        (target[level] ??= new Set()).add(id);
      }
    };
    for (const id of scan.artifactIds) {
      collect(await adapter.downloadArtifact<PermissionGrant>(id));
      if (adapter.isTimeout) return;
    }
    collect(pendingGrants);

    // Emit a complete, stable snapshot. Comments inherit the owning record's access.
    const levels = new Set([...Object.keys(accessLevelUsers), ...Object.keys(accessLevelGroups)]);
    const rules = [...levels].sort().map((level) => normalizeAsanaAccessRule({
      accessLevel: level,
      userIds: [...(accessLevelUsers[level] ?? [])].sort(),
      groupIds: [...(accessLevelGroups[level] ?? [])].sort(),
      privileges: ACCESS_LEVEL_PRIVILEGES[level],
      recordTypes: [ItemType.TASKS, ItemType.SUBTASKS],
    }));

    const previous = adapter.state.lastEmittedAccessRules;
    if (rules.length === 0) {
      if (previous) console.warn('Asana returned no grants. AirSync cannot clear an empty unified policy snapshot.');
      delete adapter.state.lastEmittedAccessRules;
    } else {
      const context = adapter.event.payload.event_context;
      const fingerprint = createHash('sha256')
        .update(JSON.stringify(rules.map(({ id, data }) => ({ id, data }))))
        .digest('hex');
      const age = previous ? Date.now() - previous.emittedAtMs : Infinity;
      const skip = isOrdinaryIncrementalSync(context) && previous?.fingerprint === fingerprint &&
        age >= 0 && age < refreshIntervalMs(context.sync_unit_id) &&
        await wasPolicyApplied(adapter.event, previous);
      if (adapter.isTimeout) return;

      if (skip) {
        previous.applied = true;
        console.log('Asana access rules match the confirmed snapshot and are not due for refresh.');
      } else {
        const repo = adapter.getRepo(ItemType.ACCESS_RULES);
        if (!repo) throw new Error('Asana access rules extraction repository is unavailable.');
        const groups = new Set(Object.values(accessLevelGroups).flatMap((ids) => [...ids]));
        // Oversized dependency sets stay replayable without growing worker state.
        const groupKeys = groups.size <= 1024 ? [...groups].map(policyGroupKey) : undefined;
        await repo.push(rules);
        adapter.state.lastEmittedAccessRules = { fingerprint, emittedAtMs: Date.now(), runId, itemCount: rules.length, groupKeys };
        accessRules.total += rules.length;
      }
    }
    accessRules.completed = true;
    delete accessRules.scan;
  } finally {
    if (!accessRules.completed) {
      // Keep principal lists in private artifacts rather than SDK-logged worker state.
      if (pendingGrants.length) {
        const { id } = await adapter.uploadArtifact('asana_permission_scan', pendingGrants);
        scan.artifactIds = [...scan.artifactIds, id];
      }
      accessRules.scan = scan;
    }
  }

  console.log(`Permissions extraction completed. Access rules: ${adapter.state.access_rules.total}.`);
}
