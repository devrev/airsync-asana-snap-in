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

  it('discards the partial match when Asana expires a resumed page cursor', async () => {
    const first = setup('Intake');
    first.getProjects
      .mockResolvedValueOnce({ data: { data: [{ gid: '999', name: 'Intake' }], next_page: { offset: 'next' } } })
      .mockRejectedValueOnce(new Error('Request interrupted'));
    await expect(resolveDefaultReverseProject(first.adapter, first.client)).rejects.toThrow('Request interrupted');

    const resumed = setup('Intake', first.adapter.state);
    resumed.getProjects
      .mockRejectedValueOnce(new AxiosError('Expired cursor', undefined, undefined, undefined, { status: 400 } as AxiosResponse))
      .mockResolvedValueOnce({ data: { data: [{ gid: '200', name: 'Intake' }], next_page: null } });

    await expect(resolveDefaultReverseProject(resumed.adapter, resumed.client)).resolves.toBe('200');
    expect(resumed.getProjects).toHaveBeenLastCalledWith({ limit: 100, offset: undefined });
    expect(resumed.getReverseSyncProject).toHaveBeenCalledWith('200');
  });

  it.each([
    [{ data: [], next_page: null }, 'was not found'],
    [{ data: [], next_page: {} }, 'invalid project page cursor'],
    [{ data: { gid: '200' } }, 'invalid project list'],
  ])('does not save a routing decision from an incomplete project list', async (page, message) => {
    const { adapter, client, getProjects, postState } = setup('Intake');
    getProjects.mockResolvedValueOnce({ data: page });
    await expect(resolveDefaultReverseProject(adapter, client)).rejects.toThrow(message);
    expect(postState).not.toHaveBeenCalled();
  });

  it('clears the selection when the configured destination is removed', async () => {
    const { adapter, client } = setup('200');
    await resolveDefaultReverseProject(adapter, client);
    adapter.event.input_data.global_values = {};

    await expect(resolveDefaultReverseProject(adapter, client)).rejects.toThrow('Set Default reverse-sync project');
    expect(adapter.state.defaultReverseProject).toBeUndefined();
  });

  it('leaves the previous route intact when a new selection cannot be saved', async () => {
    const previous = setup('200');
    await resolveDefaultReverseProject(previous.adapter, previous.client);
    const { adapter, client, postState } = setup('201', previous.adapter.state);
    postState.mockRejectedValueOnce(new Error('Write stopped'));

    await expect(resolveDefaultReverseProject(adapter, client)).rejects.toThrow('Write stopped');
    expect(adapter.state.defaultReverseProject?.projectGid).toBe('200');
  });

  it('rejects a project URL from another host or a task URL before making any Asana request', async () => {
    for (const url of ['https://example.com/0/200/list', 'https://app.asana.com/0/200/300']) {
      const { adapter, client, getProjects, getReverseSyncProject } = setup(url);
      await expect(resolveDefaultReverseProject(adapter, client)).rejects.toThrow('Enter an Asana project URL');
      expect(getProjects).not.toHaveBeenCalled();
      expect(getReverseSyncProject).not.toHaveBeenCalled();
    }
  });

  it('surfaces an inaccessible saved GID without switching to another project with the same name', async () => {
    const previous = setup('Intake');
    previous.getProjects.mockResolvedValueOnce({ data: { data: [{ gid: '200', name: 'Intake' }], next_page: null } });
    await resolveDefaultReverseProject(previous.adapter, previous.client);
    const { adapter, client, getProjects, getReverseSyncProject } = setup('Intake', previous.adapter.state);
    getReverseSyncProject.mockRejectedValueOnce(new AxiosError('Permission denied', undefined, undefined, undefined,
      { status: 403 } as AxiosResponse));

    await expect(resolveDefaultReverseProject(adapter, client)).rejects.toThrow('missing or inaccessible');
    expect(getProjects).not.toHaveBeenCalled();
  });
});
