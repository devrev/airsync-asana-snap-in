import { processExtractionTask } from '@devrev/airsync-sdk';

import { AsanaClient } from '@asana/api-client';
import {
  extractGroups,
  extractTags,
  extractTasks,
  extractUsers,
  handleExtractionError,
  prepareStateForExtraction,
} from '@utils/data-helpers';
import { extractPermissions } from '@utils/permissions-helpers';

import { type ExtractorState,initialState } from '../index';

jest.mock('@devrev/airsync-sdk', () => ({
  ...jest.requireActual('@devrev/airsync-sdk'),
  processExtractionTask: jest.fn(),
}));
jest.mock('@asana/api-client');
jest.mock('@asana/data-normalization', () => ({
  normalizeAsanaUser: jest.fn(),
  normalizeAsanaTag: jest.fn(),
  normalizeAsanaTask: jest.fn(),
  normalizeAsanaSubtask: jest.fn(),
  normalizeAsanaAttachment: jest.fn(),
  normalizeAsanaComment: jest.fn(),
  normalizeAsanaLink: jest.fn(),
}));
jest.mock('@utils/data-helpers');
jest.mock('@utils/permissions-helpers');

const mockProcessTask = processExtractionTask as jest.Mock;
const mockExtractUsers = extractUsers as jest.Mock;
const mockExtractTags = extractTags as jest.Mock;
const mockExtractGroups = extractGroups as jest.Mock;
const mockExtractTasks = extractTasks as jest.Mock;
const mockHandleExtractionError = handleExtractionError as jest.Mock;
const mockPrepareState = prepareStateForExtraction as jest.Mock;
const mockExtractPermissions = extractPermissions as jest.Mock;

// eslint-disable-next-line @typescript-eslint/no-require-imports
require('./data-extraction');

const captured = mockProcessTask.mock.calls[0][0];
const taskFn: (params: { adapter: any }) => Promise<any> = captured.task;

function createMockAdapter(stateOverrides?: Partial<ExtractorState>) {
  return {
    isTimeout: false,
    shouldExtract: jest.fn().mockReturnValue(true),
    state: { ...structuredClone(initialState), ...stateOverrides },
    event: {
      payload: {
        connection_data: { key: 'test-key', org_id: 'workspace-123' },
        event_context: { external_sync_unit_id: 'project-456' },
      },
    },
    initializeRepos: jest.fn(),
    getRepo: jest.fn().mockReturnValue({ push: jest.fn() }),
  } as any;
}

describe('data-extraction worker', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (AsanaClient as unknown as jest.Mock).mockImplementation(() => ({ getProject: jest.fn().mockResolvedValue({}) }));
    mockExtractUsers.mockResolvedValue(undefined);
    mockExtractTags.mockResolvedValue(undefined);
    mockExtractGroups.mockResolvedValue(undefined);
    mockExtractTasks.mockResolvedValue(undefined);
    mockPrepareState.mockReturnValue(undefined);
    mockExtractPermissions.mockResolvedValue(undefined);
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('task', () => {
    it('stops workspace extraction before opening repositories or fetching records', async () => {
      const adapter = createMockAdapter();
      adapter.event.payload.event_context.import_slug = 'airdrop-asana-workspace';

      await expect(taskFn({ adapter })).resolves.toMatchObject({ status: 'error' });
      expect(adapter.initializeRepos).not.toHaveBeenCalled();
      expect(AsanaClient).not.toHaveBeenCalled();
    });

    it('should initialize repos, create client, prepare state, extract all types, and return success', async () => {
      const adapter = createMockAdapter();
      const taskResult = await taskFn({ adapter });

      expect(adapter.initializeRepos).toHaveBeenCalledWith(expect.any(Array));
      expect(AsanaClient).toHaveBeenCalledWith(adapter.event);
      expect(mockPrepareState).toHaveBeenCalledWith(adapter);
      expect(mockExtractUsers).toHaveBeenCalled();
      expect(mockExtractTags).toHaveBeenCalled();
      expect(mockExtractGroups).toHaveBeenCalled();
      expect(mockExtractTasks).toHaveBeenCalled();
      expect(mockExtractPermissions).toHaveBeenCalled();
      expect(taskResult).toEqual({ status: 'success' });
    });

    it('should extract in order: users, tags, groups, tasks', async () => {
      const callOrder: string[] = [];
      mockExtractUsers.mockImplementation(async () => callOrder.push('users'));
      mockExtractTags.mockImplementation(async () => callOrder.push('tags'));
      mockExtractGroups.mockImplementation(async () => callOrder.push('groups'));
      mockExtractTasks.mockImplementation(async () => callOrder.push('tasks'));

      await taskFn({ adapter: createMockAdapter() });

      expect(callOrder).toEqual(['users', 'tags', 'groups', 'tasks']);
    });

    it('should skip already-completed item types', async () => {
      const adapter = createMockAdapter({
        users: { completed: true, offset: '', total: 5 },
        tags: { completed: true, offset: '', total: 3 },
        groups: { completed: true, offset: '', total: 2 },
      });

      await taskFn({ adapter });

      expect(mockExtractUsers).not.toHaveBeenCalled();
      expect(mockExtractTags).not.toHaveBeenCalled();
      expect(mockExtractGroups).not.toHaveBeenCalled();
      expect(mockExtractTasks).toHaveBeenCalled();
    });

    it('should mark attachments, comments, subtasks, links, and permissions as completed after tasks extraction', async () => {
      const adapter = createMockAdapter();
      await taskFn({ adapter });

      expect(adapter.state.tasks.completed).toBe(true);
      expect(adapter.state.attachments.completed).toBe(true);
      expect(adapter.state.comments.completed).toBe(true);
      expect(adapter.state.subtasks.completed).toBe(true);
      expect(adapter.state.links.completed).toBe(true);
      expect(mockExtractPermissions).toHaveBeenCalled();
    });

    it('should skip item types where shouldExtract returns false', async () => {
      const adapter = createMockAdapter();
      adapter.shouldExtract.mockImplementation((type: string) => type !== 'users' && type !== 'tags');

      const taskResult = await taskFn({ adapter });

      expect(mockExtractUsers).not.toHaveBeenCalled();
      expect(mockExtractTags).not.toHaveBeenCalled();
      expect(mockExtractGroups).toHaveBeenCalled();
      expect(mockExtractTasks).toHaveBeenCalled();
      expect(taskResult).toEqual({ status: 'success' });
    });

    it('should skip permissions extraction when access_rules shouldExtract is false', async () => {
      const adapter = createMockAdapter();
      adapter.shouldExtract.mockImplementation((type: string) => type !== 'access_rules');

      const taskResult = await taskFn({ adapter });

      expect(mockExtractTasks).toHaveBeenCalled();
      expect(mockExtractPermissions).not.toHaveBeenCalled();
      expect(taskResult).toEqual({ status: 'success' });
    });

    it('resumes pending permissions after tasks have completed', async () => {
      const adapter = createMockAdapter({ tasks: { ...initialState.tasks, completed: true } });

      const result = await taskFn({ adapter });

      expect(mockExtractTasks).not.toHaveBeenCalled();
      expect(mockExtractPermissions).toHaveBeenCalledWith(expect.anything(), adapter);
      expect(result).toEqual({ status: 'success' });
    });

    it('does not re-extract completed permissions on continuation', async () => {
      const adapter = createMockAdapter({ access_rules: { completed: true, total: 1 } });

      expect(await taskFn({ adapter })).toEqual({ status: 'success' });
      expect(mockExtractPermissions).not.toHaveBeenCalled();
    });

    it('extracts permissions independently when tasks are out of scope', async () => {
      const adapter = createMockAdapter();
      adapter.shouldExtract.mockImplementation((type: string) => type !== 'tasks');

      await taskFn({ adapter });

      expect(mockExtractTasks).not.toHaveBeenCalled();
      expect(mockExtractPermissions).toHaveBeenCalled();
    });

    it('returns progress and retries permissions after a timeout', async () => {
      const adapter = createMockAdapter();
      mockExtractPermissions.mockImplementationOnce(async () => {
        adapter.isTimeout = true;
      });

      expect(await taskFn({ adapter })).toEqual({ status: 'progress' });
      expect(adapter.state.tasks.completed).toBe(true);
      adapter.isTimeout = false;
      expect(await taskFn({ adapter })).toEqual({ status: 'success' });
      expect(mockExtractTasks).toHaveBeenCalledTimes(1);
      expect(mockExtractPermissions).toHaveBeenCalledTimes(2);
    });

    it('returns delay and retries permissions after a rate limit', async () => {
      const adapter = createMockAdapter();
      mockExtractPermissions.mockRejectedValueOnce(new Error('rate limited'));
      mockHandleExtractionError.mockReturnValue({ delay: 60 });

      expect(await taskFn({ adapter })).toEqual({ status: 'delay', delaySeconds: 60 });
      expect(await taskFn({ adapter })).toEqual({ status: 'success' });
      expect(mockExtractTasks).toHaveBeenCalledTimes(1);
      expect(mockExtractPermissions).toHaveBeenCalledTimes(2);
    });

    it('reports a permission extraction error without marking it complete', async () => {
      const adapter = createMockAdapter();
      mockExtractPermissions.mockRejectedValueOnce(new Error('permission read failed'));
      mockHandleExtractionError.mockReturnValue({ error: { message: 'permission read failed' } });

      expect(await taskFn({ adapter })).toEqual({ status: 'error', error: { message: 'permission read failed' } });
      expect(adapter.state.access_rules.completed).toBe(false);
      expect(await taskFn({ adapter })).toEqual({ status: 'success' });
      expect(mockExtractTasks).toHaveBeenCalledTimes(1);
      expect(mockExtractPermissions).toHaveBeenCalledTimes(2);
    });

    it('should skip all extractions and still return success when no item types are in scope', async () => {
      const adapter = createMockAdapter();
      adapter.shouldExtract.mockReturnValue(false);

      const taskResult = await taskFn({ adapter });

      expect(mockExtractUsers).not.toHaveBeenCalled();
      expect(mockExtractTags).not.toHaveBeenCalled();
      expect(mockExtractGroups).not.toHaveBeenCalled();
      expect(mockExtractTasks).not.toHaveBeenCalled();
      expect(mockExtractPermissions).not.toHaveBeenCalled();
      expect(taskResult).toEqual({ status: 'success' });
    });

    it('should return delay when extraction error has delay', async () => {
      const error = new Error('rate limited');
      mockExtractUsers.mockRejectedValue(error);
      mockHandleExtractionError.mockReturnValue({ delay: 60 });

      const adapter = createMockAdapter();
      const taskResult = await taskFn({ adapter });

      expect(mockHandleExtractionError).toHaveBeenCalledWith(error);
      expect(taskResult).toEqual({ status: 'delay', delaySeconds: 60 });
      expect(taskResult.status).not.toBe('success');
    });

    it('should return error when extraction error has no delay', async () => {
      const error = new Error('server error');
      const extractionError = { message: 'server error' };
      mockExtractUsers.mockRejectedValue(error);
      mockHandleExtractionError.mockReturnValue({ error: extractionError });

      const adapter = createMockAdapter();
      const taskResult = await taskFn({ adapter });

      expect(taskResult).toEqual({ status: 'error', error: extractionError });
      expect(taskResult.status).not.toBe('success');
    });

    it('should stop extraction and return progress when timeout occurs before starting', async () => {
      const adapter = createMockAdapter();
      adapter.isTimeout = true;

      const taskResult = await taskFn({ adapter });

      expect(mockExtractUsers).not.toHaveBeenCalled();
      expect(taskResult).toEqual({ status: 'progress' });
    });

    it('should stop extraction when timeout occurs mid-extraction', async () => {
      const adapter = createMockAdapter();
      mockExtractUsers.mockImplementation(async () => {
        adapter.isTimeout = true;
      });

      const taskResult = await taskFn({ adapter });

      expect(mockExtractUsers).toHaveBeenCalled();
      expect(mockExtractTags).not.toHaveBeenCalled();
      expect(taskResult).toEqual({ status: 'progress' });
    });

  });

  describe('onTimeout', () => {
    it('should use the SDK timeout handler', () => {
      expect(captured.onTimeout).toBeUndefined();
    });
  });
});
