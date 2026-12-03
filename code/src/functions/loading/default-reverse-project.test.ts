import { createMockEvent, createTestLoadingAdapter } from '@devrev/airsync-sdk';
import { AxiosError, type AxiosResponse } from 'axios';

import type { AsanaClient } from '@asana/api-client';

import { resolveDefaultReverseProject } from './default-reverse-project';
import type { LoaderState } from './index';

describe('workspace reverse project selection', () => {
  function setup(selection: string, initialState: LoaderState = {}) {
    const event = createMockEvent('http://localhost:0');
    event.input_data.global_values = { default_reverse_sync_project: selection };
    const adapter = createTestLoadingAdapter({ event, initialState });
    const postState = jest.spyOn(adapter, 'postState').mockResolvedValue();
    const getProjects = jest.fn();
    const getReverseSyncProject = jest.fn(async (gid: string) => ({
      data: { data: { gid, workspace: { gid: '100' }, archived: false } },
    }));
    const client = { workspaceId: '100', getProjects, getReverseSyncProject } as unknown as AsanaClient;
    return { adapter, client, getProjects, getReverseSyncProject, postState };
  }

  it.each(['200', 'https://app.asana.com/0/200/list?x=1', 'https://app.asana.com/1/100/project/200/board'])(
    'validates explicit selection %s without listing projects',
    async (selection) => {
      const { adapter, client, getProjects, getReverseSyncProject, postState } = setup(selection);
      await expect(resolveDefaultReverseProject(adapter, client)).resolves.toBe('200');
      expect(getProjects).not.toHaveBeenCalled();
      expect(getReverseSyncProject).toHaveBeenCalledWith('200');
      expect(postState).toHaveBeenCalledTimes(1);
    }
  );

  it('rejects duplicate exact names even when the second match is on a later page', async () => {
    const { adapter, client, getProjects, getReverseSyncProject } = setup('Intake');
    getProjects
      .mockResolvedValueOnce({ data: { data: [{ gid: '200', name: 'Intake' }], next_page: { offset: 'next' } } })
      .mockResolvedValueOnce({ data: { data: [{ gid: '201', name: 'Intake' }], next_page: null } });

    await expect(resolveDefaultReverseProject(adapter, client)).rejects.toThrow('Multiple Asana projects match');
    expect(getProjects).toHaveBeenLastCalledWith({ limit: 100, offset: 'next' });
    expect(getReverseSyncProject).not.toHaveBeenCalled();
    expect(adapter.state.defaultProjectSearch).toBeUndefined();
  });

  it.each([
    [{ gid: '200', workspace: { gid: '999' }, archived: false }, 'must belong to the connected Asana organization'],
    [{ gid: '200', workspace: { gid: '100' }, archived: true }, 'must be an active Asana project'],
  ])('rejects a project with an unusable workspace or archive status', async (project, message) => {
    const { adapter, client, getReverseSyncProject, postState } = setup('200');
    getReverseSyncProject.mockResolvedValueOnce({ data: { data: project } });
    await expect(resolveDefaultReverseProject(adapter, client)).rejects.toThrow(message);
    expect(postState).not.toHaveBeenCalled();
  });

  it('resolves a new setting even with a saved project for the previous setting', async () => {
    const previous = setup('200');
    await resolveDefaultReverseProject(previous.adapter, previous.client);
    const replacement = setup('201', previous.adapter.state);

    await expect(resolveDefaultReverseProject(replacement.adapter, replacement.client)).resolves.toBe('201');
    expect(replacement.adapter.state.defaultReverseProject?.projectGid).toBe('201');
  });

  it('retains the match when final GID validation is delayed', async () => {
    const first = setup('Intake');
    first.getProjects.mockResolvedValueOnce({ data: { data: [{ gid: '200', name: 'Intake' }], next_page: null } });
    first.getReverseSyncProject.mockRejectedValueOnce(new AxiosError('Rate limited', undefined, undefined, undefined,
      { status: 429 } as AxiosResponse));
    await expect(resolveDefaultReverseProject(first.adapter, first.client)).rejects.toThrow('Rate limited');

    const next = setup('Intake', first.adapter.state);
    await expect(resolveDefaultReverseProject(next.adapter, next.client)).resolves.toBe('200');
    expect(next.getProjects).not.toHaveBeenCalled();
    expect(next.adapter.state.defaultProjectSearch).toBeUndefined();
  });
});
