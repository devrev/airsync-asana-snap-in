import { createHash } from 'node:crypto';
import { ExtractionAdapter, SyncMode } from '@devrev/airsync-sdk';

import { AsanaClient } from '@asana/api-client';
import { AccessLevel, ItemType } from '@asana/constants';
import { normalizeAsanaAccessRule } from '@asana/data-normalization';
import type { AsanaAccessRulePrivilege, AsanaProjectMembership } from '@asana/types';

import type { ExtractorState } from '../functions/extraction/index';

const ACCESS_LEVEL_PRIVILEGES: Record<string, AsanaAccessRulePrivilege[]> = {
  [AccessLevel.ADMIN]: ['create', 'read', 'update', 'delete'],
  [AccessLevel.EDITOR]: ['create', 'read', 'update', 'delete'],
  [AccessLevel.COMMENTER]: ['read'],
  [AccessLevel.VIEWER]: ['read'],
};

const HOUR_MS = 60 * 60 * 1000;

/** Spread refreshes predictably across sync units without delaying them past 24 hours. */
function refreshIntervalMs(syncUnitId: string): number {
  const offset = createHash('sha256').update(syncUnitId).digest().readUInt32BE();
  return 20 * HOUR_MS + (offset % (4 * HOUR_MS));
}

/**
 * Fetch all project memberships with pagination.
 * Returns the raw list of ProjectMembershipCompact objects.
 */
async function fetchAllProjectMemberships(asanaClient: AsanaClient): Promise<AsanaProjectMembership[]> {
  const memberships: AsanaProjectMembership[] = [];
  let offset = '';

  do {
    const response = await asanaClient.getProjectMembershipsForProject({
      ...(offset ? { offset } : {}),
    });
    const page = response.data?.data;
    if (!Array.isArray(page)) throw new Error('Asana returned an invalid project memberships page.');
    memberships.push(...page);
    offset = response.data?.next_page?.offset || '';
  } while (offset);

  return memberships;
}

/**
 * Fetch all workspace team GIDs for public_to_workspace permission assignment.
 */
async function getAllWorkspaceTeamGids(asanaClient: AsanaClient): Promise<string[]> {
  const teamGids: string[] = [];
  let offset = '';

  do {
    const response = await asanaClient.getTeamsForWorkspace({
      ...(offset ? { offset } : {}),
    });
    const teams = response.data?.data;
    if (!Array.isArray(teams)) throw new Error('Asana returned an invalid workspace teams page.');
    for (const team of teams) {
      if (team.gid) {
        teamGids.push(team.gid);
      }
    }
    offset = response.data?.next_page?.offset || '';
  } while (offset);

  return teamGids;
}

/**
 * Fetch all workspace user GIDs for public_to_workspace permission assignment.
 */
async function getAllExtractedUserGids(asanaClient: AsanaClient): Promise<string[]> {
  const userGids: string[] = [];
  let offset = '';

  do {
    const response = await asanaClient.getUsersForWorkspace({
      ...(offset ? { offset } : {}),
    });
    const users = response.data?.data;
    if (!Array.isArray(users)) throw new Error('Asana returned an invalid workspace users page.');
    for (const user of users) {
      if (user.gid) {
        userGids.push(user.gid);
      }
    }
    offset = response.data?.next_page?.offset || '';
  } while (offset);

  return userGids;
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
  const privacySetting = projectResponse.data?.data?.privacy_setting;
  console.log(`Project privacy setting: ${privacySetting}`);

  const memberships = await fetchAllProjectMemberships(asanaClient);
  console.log(`Fetched ${memberships.length} project memberships.`);

  // Separate members by type and group by access level
  const accessLevelUsers: Record<string, string[]> = {};
  const accessLevelGroups: Record<string, string[]> = {};

  for (const membership of memberships) {
    const accessLevel = membership.access_level ?? AccessLevel.VIEWER;
    const memberGid = membership.member?.gid;
    const memberType = membership.member?.resource_type;

    if (!memberGid) {
      console.warn(`Skipping membership: member data is missing.`);
      continue;
    }

    if (memberType === 'team') {
      if (!accessLevelGroups[accessLevel]) {
        accessLevelGroups[accessLevel] = [];
      }
      accessLevelGroups[accessLevel].push(memberGid);
    } else {
      if (!accessLevelUsers[accessLevel]) {
        accessLevelUsers[accessLevel] = [];
      }
      accessLevelUsers[accessLevel].push(memberGid);
    }
  }

  // Grant access according to the project's privacy setting.
  //
  // A private Asana project is only visible to its explicit members, so access must
  // be limited to the members collected above. Only a project that is public to the
  // whole workspace should grant workspace-wide access; otherwise every workspace
  // user/team would inherit read access to a private project's synced tasks.
  if (privacySetting === 'public_to_workspace') {
    // The project is visible to everyone in the workspace, so mirror that by
    // granting all workspace users and all workspace teams VIEWER access.
    console.log('Project is public_to_workspace. Adding all workspace users and teams as viewers.');

    const allUserGids = await getAllExtractedUserGids(asanaClient);
    if (!accessLevelUsers[AccessLevel.VIEWER]) {
      accessLevelUsers[AccessLevel.VIEWER] = [];
    }
    const existingViewerSet = new Set(accessLevelUsers[AccessLevel.VIEWER]);
    for (const gid of allUserGids) {
      if (!existingViewerSet.has(gid)) {
        accessLevelUsers[AccessLevel.VIEWER].push(gid);
      }
    }

    const allTeamGids = await getAllWorkspaceTeamGids(asanaClient);
    if (allTeamGids.length > 0) {
      if (!accessLevelGroups[AccessLevel.VIEWER]) {
        accessLevelGroups[AccessLevel.VIEWER] = [];
      }
      const existingGroupSet = new Set(accessLevelGroups[AccessLevel.VIEWER]);
      for (const gid of allTeamGids) {
        if (!existingGroupSet.has(gid)) {
          accessLevelGroups[AccessLevel.VIEWER].push(gid);
        }
      }
    }
  } else {
    // Private project: access is limited to the explicit project members collected
    // above (users and teams that were directly granted access in Asana). Do NOT
    // grant any workspace-wide access here.
    const directUserCount = Object.values(accessLevelUsers).reduce((sum, ids) => sum + ids.length, 0);
    const directGroupCount = Object.values(accessLevelGroups).reduce((sum, ids) => sum + ids.length, 0);
    console.log(
      `Private project ('${privacySetting}'): restricting access to ` +
        `${directUserCount} direct member user(s) and ${directGroupCount} direct member team(s).`
    );
  }

  if (adapter.isTimeout) {
    console.log('Timeout during permissions extraction (before access rules).');
    return;
  }

  // Build the complete snapshot in a stable order regardless of Asana page order.
  // Only tasks and subtasks support object-level access; comments inherit from parent
  const allAccessLevels = new Set([...Object.keys(accessLevelUsers), ...Object.keys(accessLevelGroups)]);
  const recordTypes = ['tasks', 'subtasks'];

  const rules = [];
  for (const level of [...allAccessLevels].sort()) {
    const userIds = [...new Set(accessLevelUsers[level])].sort();
    const groupIds = [...new Set(accessLevelGroups[level])].sort();
    if (userIds.length === 0 && groupIds.length === 0) continue;
    const privileges = ACCESS_LEVEL_PRIVILEGES[level] ?? ACCESS_LEVEL_PRIVILEGES[AccessLevel.VIEWER];
    rules.push(normalizeAsanaAccessRule({
      accessLevel: level,
      userIds,
      groupIds,
      privileges,
      recordTypes,
    }));
  }

  const previous = adapter.state.lastEmittedAccessRules;
  if (rules.length === 0) {
    if (previous) console.warn('Asana returned no grants. AirSync cannot clear an empty unified policy snapshot.');
    // Omission cannot clear previous grants. If grants reappear, send a fresh snapshot.
    delete adapter.state.lastEmittedAccessRules;
  } else {
    const { mode, sync_unit_id: syncUnitId } = adapter.event.payload.event_context;
    const fingerprint = createHash('sha256')
      .update(JSON.stringify(rules.map(({ id, data }) => ({ id, data }))))
      .digest('hex');
    const now = Date.now();
    const age = previous ? now - previous.emittedAtMs : Infinity;
    const skip = mode === SyncMode.INCREMENTAL && previous?.fingerprint === fingerprint &&
      age >= 0 && age < refreshIntervalMs(syncUnitId);

    if (skip) {
      console.log('Asana access rules are unchanged and not due for refresh.');
    } else {
      const repo = adapter.getRepo(ItemType.ACCESS_RULES);
      if (!repo) throw new Error('Asana access rules extraction repository is unavailable.');
      await repo.push(rules);
      // SDK finalization uploads buffered records before persisting this state.
      adapter.state.lastEmittedAccessRules = { fingerprint, emittedAtMs: Date.now() };
      adapter.state.access_rules.total += rules.length;
    }
  }

  adapter.state.groups.completed = true;
  adapter.state.group_memberships.completed = true;
  adapter.state.access_rules.completed = true;

  console.log(
    `Permissions extraction completed. ` +
      `Groups: ${adapter.state.groups.total}, ` +
      `Group memberships: ${adapter.state.group_memberships.total}, ` +
      `Access rules: ${adapter.state.access_rules.total}.`
  );
}
