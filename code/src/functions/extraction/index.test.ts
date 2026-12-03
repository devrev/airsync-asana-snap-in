import { createMockEvent, spawn } from '@devrev/airsync-sdk';

import run, { initialState } from './index';

jest.mock('@devrev/airsync-sdk', () => ({
  ...jest.requireActual('@devrev/airsync-sdk'),
  spawn: jest.fn().mockResolvedValue(undefined),
}));

it('installs the workspace mapping under its import slug and keeps the project mapping available', async () => {
  const projectEvent = createMockEvent('http://localhost:0');
  projectEvent.payload.event_context.import_slug = 'airdrop-asana-extractor';
  const workspaceEvent = createMockEvent('http://localhost:0');
  workspaceEvent.payload.event_context.import_slug = 'airdrop-asana-workspace';

  await run([projectEvent, workspaceEvent]);

  expect(spawn).toHaveBeenNthCalledWith(1, expect.objectContaining({ event: projectEvent, initialState }));
  expect(jest.mocked(spawn).mock.calls[0][0].initialDomainMapping).not.toHaveProperty('additional_mappings.import_slug');
  expect(spawn).toHaveBeenNthCalledWith(2, expect.objectContaining({
    event: workspaceEvent,
    initialState,
    initialDomainMapping: expect.objectContaining({
      additional_mappings: expect.objectContaining({ import_slug: 'airdrop-asana-workspace' }),
    }),
  }));
});
