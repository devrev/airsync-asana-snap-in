import { SyncMode, TimeValueType } from '@devrev/airsync-sdk';

import { extractPermissions } from './permissions-helpers';

describe('extractPermissions', () => {
  const mockPush = jest.fn();

  function createPermissionsAdapter(overrides?: { isTimeout?: boolean; accessRulesCompleted?: boolean }) {
    const artifacts = new Map<string, unknown[]>();
    return {
      isTimeout: overrides?.isTimeout ?? false,
      event: { payload: { event_context: { mode: SyncMode.INCREMENTAL, sync_unit_id: 'sync-unit-1', run_id: 'run-1' } } },
      state: {
        groups: { completed: false, offset: '', total: 0 },
        group_memberships: { completed: false, total: 0 },
        access_rules: { completed: overrides?.accessRulesCompleted ?? false, total: 0 },
      },
      getRepo: jest.fn().mockReturnValue({ push: mockPush }),
      uploadArtifact: jest.fn(async (_itemType: string, grants: unknown[]) => {
        const id = `page-${artifacts.size}`;
        artifacts.set(id, structuredClone(grants));
        return { id };
      }),
      downloadArtifact: jest.fn(async (id: string) => artifacts.get(id)),
    } as any;
  }

  function createPermissionsClient(options: {
    privacySetting?: string;
    memberships?: { memberGid: string; memberType: string; memberName: string; accessLevel: string }[];
    teamMembers?: Record<string, { gid: string }[]>;
    workspaceUsers?: { gid: string }[];
    workspaceTeams?: { gid: string }[];
  }) {
    const memberships = (options.memberships ?? []).map((m) => ({
      gid: `pm_${m.memberGid}`,
      member: { gid: m.memberGid, resource_type: m.memberType, name: m.memberName },
      access_level: m.accessLevel,
    }));

    return {
      getProject: jest.fn().mockResolvedValue({
        data: { data: { privacy_setting: options.privacySetting ?? 'private' } },
      }),
      getProjectMembershipsForProject: jest.fn().mockResolvedValue({
        data: { data: memberships, next_page: null },
      }),
      getTeamMembershipsForTeam: jest.fn().mockImplementation((teamGid: string) => {
        const members = options.teamMembers?.[teamGid] ?? [];
        return Promise.resolve({
          data: {
            data: members.map((m) => ({ user: m })),
            next_page: null,
          },
        });
      }),
      getUsersForWorkspace: jest.fn().mockResolvedValue({
        data: {
          data: options.workspaceUsers ?? [],
          next_page: null,
        },
      }),
      getTeamsForWorkspace: jest.fn().mockResolvedValue({
        data: {
          data: options.workspaceTeams ?? [],
          next_page: null,
        },
      }),
    } as any;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation();
    jest.spyOn(console, 'warn').mockImplementation();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should skip extraction if already completed', async () => {
    const client = createPermissionsClient({});
    const adapter = createPermissionsAdapter({ accessRulesCompleted: true });

    await extractPermissions(client, adapter);

    expect(client.getProject).not.toHaveBeenCalled();
  });

  it('should extract user memberships and create access rules', async () => {
    const client = createPermissionsClient({
      memberships: [
        { memberGid: 'u1', memberType: 'user', memberName: 'Alice', accessLevel: 'admin' },
        { memberGid: 'u2', memberType: 'user', memberName: 'Bob', accessLevel: 'viewer' },
      ],
    });
    const adapter = createPermissionsAdapter();

    await extractPermissions(client, adapter);

    expect(adapter.state.access_rules.completed).toBe(true);
    expect(adapter.state.access_rules.total).toBe(2);
    expect(adapter.state.groups.total).toBe(0);
  });

  it('should reference team members in access rules without creating groups', async () => {
    const client = createPermissionsClient({
      memberships: [
        { memberGid: 'team-1', memberType: 'team', memberName: 'Engineering', accessLevel: 'editor' },
      ],
    });
    const adapter = createPermissionsAdapter();

    await extractPermissions(client, adapter);

    expect(adapter.state.groups.total).toBe(0);
    expect(adapter.state.group_memberships.total).toBe(0);
    expect(adapter.state.groups.completed).toBe(false);
    expect(adapter.state.group_memberships.completed).toBe(false);
    expect(adapter.state.access_rules.total).toBe(1);
  });

  it('should add workspace users and teams as viewers for public_to_workspace projects', async () => {
    const client = createPermissionsClient({
      privacySetting: 'public_to_workspace',
      memberships: [
        { memberGid: 'u1', memberType: 'user', memberName: 'Alice', accessLevel: 'admin' },
      ],
      workspaceUsers: [{ gid: 'u1' }, { gid: 'u2' }, { gid: 'u3' }],
      workspaceTeams: [{ gid: 't1' }, { gid: 't2' }],
    });
    const adapter = createPermissionsAdapter();

    await extractPermissions(client, adapter);

    expect(client.getUsersForWorkspace).toHaveBeenCalled();
    expect(client.getTeamsForWorkspace).toHaveBeenCalled();
    // Should have 2 rules: admin (u1) + viewer (users: u2, u3 + groups: t1, t2)
    expect(adapter.state.access_rules.total).toBe(2);

    // Verify the viewer rule includes permission_groups
    const viewerRule = mockPush.mock.calls[0][0].find((rule: any) => rule.id === 'access_rule_viewer');
    expect(viewerRule).toBeDefined();
    expect(viewerRule.data.permission_groups).toEqual(['t1', 't2']);
  });

  // ASCN-161 regression: a private project must NOT grant access to workspace teams
  // that are not explicit project members. Only the direct members should get access.
  it('should NOT grant workspace-wide access for private projects (ASCN-161)', async () => {
    const client = createPermissionsClient({
      privacySetting: 'private',
      memberships: [
        { memberGid: 'u1', memberType: 'user', memberName: 'Alice', accessLevel: 'admin' },
        { memberGid: 'u2', memberType: 'user', memberName: 'Bob', accessLevel: 'viewer' },
      ],
      // These workspace teams/users exist but have NO direct project membership.
      workspaceUsers: [{ gid: 'u1' }, { gid: 'u2' }, { gid: 'outsider' }],
      workspaceTeams: [{ gid: 't1' }, { gid: 't2' }],
    });
    const adapter = createPermissionsAdapter();

    await extractPermissions(client, adapter);

    // The blanket workspace team/user lookups must not be used for private projects.
    expect(client.getTeamsForWorkspace).not.toHaveBeenCalled();
    expect(client.getUsersForWorkspace).not.toHaveBeenCalled();

    // Only the two direct members produce rules: admin (u1) + viewer (u2). No groups.
    expect(adapter.state.access_rules.total).toBe(2);

    const viewerRule = mockPush.mock.calls[0][0].find((rule: any) => rule.id === 'access_rule_viewer');
    expect(viewerRule).toBeDefined();
    // Bob is the only viewer; no workspace teams leaked in as groups.
    expect(viewerRule.data.permission_users).toEqual(['u2']);
    expect(viewerRule.data.permission_groups).toEqual([]);
  });

  it('should keep team access for private projects when a team is a direct member', async () => {
    const client = createPermissionsClient({
      privacySetting: 'private',
      memberships: [
        { memberGid: 'u1', memberType: 'user', memberName: 'Alice', accessLevel: 'admin' },
        { memberGid: 'team-1', memberType: 'team', memberName: 'Engineering', accessLevel: 'viewer' },
      ],
      workspaceTeams: [{ gid: 'team-1' }, { gid: 'team-2' }],
    });
    const adapter = createPermissionsAdapter();

    await extractPermissions(client, adapter);

    // No workspace-wide lookup for private projects.
    expect(client.getTeamsForWorkspace).not.toHaveBeenCalled();
    expect(adapter.state.access_rules.total).toBe(2);

    const viewerRule = mockPush.mock.calls[0][0].find((rule: any) => rule.id === 'access_rule_viewer');
    expect(viewerRule).toBeDefined();
    // Only the directly-added team, not team-2.
    expect(viewerRule.data.permission_groups).toEqual(['team-1']);
  });

  it('should create a single read rule for commenter access level', async () => {
    const client = createPermissionsClient({
      memberships: [
        { memberGid: 'u1', memberType: 'user', memberName: 'Alice', accessLevel: 'commenter' },
      ],
    });
    const adapter = createPermissionsAdapter();

    await extractPermissions(client, adapter);

    // Commenter gets read on tasks/subtasks only; comments inherit from parent
    expect(adapter.state.access_rules.total).toBe(1);
  });

  it('should stop on timeout before access rules generation', async () => {
    const client = createPermissionsClient({
      memberships: [
        { memberGid: 'u1', memberType: 'user', memberName: 'Alice', accessLevel: 'admin' },
      ],
    });
    const adapter = createPermissionsAdapter();
    // Set timeout during membership fetching so it triggers before access rule creation
    client.getProjectMembershipsForProject.mockImplementationOnce(() => {
      adapter.isTimeout = true;
      return Promise.resolve({
        data: {
          data: [{ gid: 'pm_u1', member: { gid: 'u1', resource_type: 'user', name: 'Alice' }, access_level: 'admin' }],
          next_page: { offset: 'next' },
        },
      });
    });

    await extractPermissions(client, adapter);

    expect(client.getProjectMembershipsForProject).toHaveBeenCalledTimes(1);
    expect(mockPush).not.toHaveBeenCalled();
    expect(adapter.state.access_rules.completed).toBe(false);
  });

  it('resumes consecutive timeouts from the next completed page and emits one complete snapshot', async () => {
    const adapter = createPermissionsAdapter();
    const client = createPermissionsClient({});
    const page = (gid: string, next?: string) => ({
      data: { data: [{ member: { gid, resource_type: 'user' }, access_level: 'viewer' }],
        next_page: next ? { offset: next } : null },
    });
    client.getProjectMembershipsForProject
      .mockImplementationOnce(async () => { adapter.isTimeout = true; return page('u1', 'second'); })
      .mockImplementationOnce(async () => { adapter.isTimeout = true; return page('u2', 'third'); })
      .mockResolvedValueOnce(page('u3'));

    await extractPermissions(client, adapter);
    expect(adapter.state.access_rules.scan).toMatchObject({ offset: 'second', artifactIds: ['page-0'] });
    adapter.state = JSON.parse(JSON.stringify(adapter.state));
    adapter.isTimeout = false;
    await extractPermissions(client, adapter);
    expect(adapter.state.access_rules.scan).toMatchObject({ offset: 'third', artifactIds: ['page-0', 'page-1'] });
    expect(mockPush).not.toHaveBeenCalled();

    adapter.state = JSON.parse(JSON.stringify(adapter.state));
    adapter.isTimeout = false;
    await extractPermissions(client, adapter);

    expect(client.getProjectMembershipsForProject.mock.calls).toEqual([[{}], [{ offset: 'second' }], [{ offset: 'third' }]]);
    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(mockPush.mock.calls[0][0][0].data.permission_users).toEqual(['u1', 'u2', 'u3']);
    expect(adapter.state.access_rules).toEqual({ completed: true, total: 1 });
  });

  it('discards previously collected grants before restarting an expired scan', async () => {
    const adapter = createPermissionsAdapter();
    const client = createPermissionsClient({});
    client.getProjectMembershipsForProject.mockImplementationOnce(async () => {
      adapter.isTimeout = true;
      return { data: { data: [{ member: { gid: 'removed', resource_type: 'user' }, access_level: 'viewer' }],
        next_page: { offset: 'expired' } } };
    });
    await extractPermissions(client, adapter);

    adapter.isTimeout = false;
    client.getProjectMembershipsForProject
      .mockRejectedValueOnce({ isAxiosError: true, response: { status: 400, data: { errors: [{ message: 'Pagination token has expired' }] } } })
      .mockResolvedValueOnce({ data: { data: [{ member: { gid: 'current', resource_type: 'user' }, access_level: 'viewer' }] } });
    await extractPermissions(client, adapter);

    expect(client.getProjectMembershipsForProject.mock.calls).toEqual([[{}], [{ offset: 'expired' }], [{}]]);
    expect(adapter.downloadArtifact).not.toHaveBeenCalled();
    expect(mockPush.mock.calls[0][0][0].data.permission_users).toEqual(['current']);
  });

  it('should handle empty project memberships', async () => {
    const client = createPermissionsClient({ memberships: [] });
    const adapter = createPermissionsAdapter();

    await extractPermissions(client, adapter);

    expect(adapter.state.access_rules.completed).toBe(true);
    expect(adapter.state.access_rules.total).toBe(0);
  });

  const admin = { memberGid: 'u1', memberType: 'user', memberName: 'Alice', accessLevel: 'admin' };
  const viewer = { memberGid: 'u2', memberType: 'user', memberName: 'Bob', accessLevel: 'viewer' };

  async function nextIncremental(adapter: ReturnType<typeof createPermissionsAdapter>, options: Parameters<typeof createPermissionsClient>[0]) {
    adapter.state.access_rules = { completed: false, total: 0 };
    mockPush.mockClear();
    await extractPermissions(createPermissionsClient(options), adapter);
  }

  it('skips reordered and duplicate grants before refresh, then resends them by 24 hours', async () => {
    const start = Date.UTC(2026, 0, 1);
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
    const adapter = createPermissionsAdapter();
    await extractPermissions(createPermissionsClient({ memberships: [admin, viewer] }), adapter);
    const first = adapter.state.lastEmittedAccessRules;
    first.applied = true;

    clock.mockReturnValue(start + 19 * 60 * 60 * 1000);
    await nextIncremental(adapter, { memberships: [viewer, admin, viewer] });
    expect(mockPush).not.toHaveBeenCalled();
    expect(adapter.state.access_rules).toEqual({ completed: true, total: 0 });
    expect(adapter.state.lastEmittedAccessRules).toEqual(first);

    clock.mockReturnValue(start + 24 * 60 * 60 * 1000);
    await nextIncremental(adapter, { memberships: [viewer, admin] });
    expect(mockPush.mock.calls[0][0]).toHaveLength(2);
    expect(adapter.state.lastEmittedAccessRules).toMatchObject({ fingerprint: first.fingerprint, emittedAtMs: Date.now() });
  });

  it('resends an unchanged policy for an explicit backfill', async () => {
    const adapter = createPermissionsAdapter();
    await extractPermissions(createPermissionsClient({ memberships: [admin] }), adapter);
    adapter.event.payload.event_context.extraction_start_time = {
      type: TimeValueType.ABSOLUTE_TIME,
      value: '2024-01-01T00:00:00Z',
    };

    await nextIncremental(adapter, { memberships: [admin] });

    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(adapter.state.access_rules.total).toBe(1);
  });

  it('sends the complete remaining policy set immediately when the project becomes private', async () => {
    const adapter = createPermissionsAdapter();
    const editor = { ...viewer, accessLevel: 'editor' };
    await extractPermissions(createPermissionsClient({
      privacySetting: 'public_to_workspace', memberships: [admin, editor], workspaceUsers: [{ gid: 'workspace-viewer' }],
    }), adapter);

    await nextIncremental(adapter, { memberships: [admin, editor] });

    expect(mockPush.mock.calls[0][0].map((rule: any) => rule.id)).toEqual(['access_rule_admin', 'access_rule_editor']);
  });

  it('resends grants that reappear after an empty snapshot', async () => {
    const adapter = createPermissionsAdapter();
    await extractPermissions(createPermissionsClient({ memberships: [admin] }), adapter);

    await nextIncremental(adapter, { memberships: [] });
    expect(mockPush).not.toHaveBeenCalled();
    expect(adapter.state.lastEmittedAccessRules).toBeUndefined();

    await nextIncremental(adapter, { memberships: [admin] });
    expect(mockPush).toHaveBeenCalledTimes(1);
  });

  it('keeps the previous checkpoint if a later memberships page is invalid', async () => {
    const adapter = createPermissionsAdapter();
    await extractPermissions(createPermissionsClient({ memberships: [admin, viewer] }), adapter);
    const previous = adapter.state.lastEmittedAccessRules;
    mockPush.mockClear();
    adapter.state.access_rules = { completed: false, total: 0 };
    const client = createPermissionsClient({});
    client.getProjectMembershipsForProject
      .mockResolvedValueOnce({ data: { data: [], next_page: { offset: 'next' } } })
      .mockResolvedValueOnce({ data: {} });

    await expect(extractPermissions(client, adapter)).rejects.toThrow('invalid project memberships page');
    expect(mockPush).not.toHaveBeenCalled();
    expect(adapter.state.lastEmittedAccessRules).toEqual(previous);
  });

  it('rejects a project response without visibility before exporting policies', async () => {
    const adapter = createPermissionsAdapter();
    const client = createPermissionsClient({ memberships: [admin] });
    client.getProject.mockResolvedValue({ data: { data: {} } });

    await expect(extractPermissions(client, adapter)).rejects.toThrow('project privacy setting');
    expect(mockPush).not.toHaveBeenCalled();
    expect(adapter.state.access_rules.completed).toBe(false);
  });

  it('rejects a membership missing its principal type instead of publishing a partial replacement', async () => {
    const adapter = createPermissionsAdapter();
    const client = createPermissionsClient({ memberships: [admin] });
    client.getProjectMembershipsForProject.mockResolvedValue({ data: { data: [
      { member: { gid: 'u1', resource_type: 'user' }, access_level: 'admin' },
      { member: { gid: 'another-principal' }, access_level: 'editor' },
    ] } });

    await expect(extractPermissions(client, adapter)).rejects.toThrow('project membership principal');
    expect(mockPush).not.toHaveBeenCalled();
    expect(adapter.state.access_rules.completed).toBe(false);
  });
});
