import { ExtractionAdapter, SyncMode, TimeValueType } from '@devrev/airsync-sdk';

import { ItemType } from '@asana/constants';

import type { ExtractorState } from '../functions/extraction';
import { pruneWorkspaceRecordCheckpoints, pushWorkspaceRecords } from './incremental-records';

const hour = 60 * 60 * 1000;
const tag = (id: string) => ({ id, created_date: '2026-01-01T00:00:00Z', modified_date: '2026-01-01T00:00:00Z', data: { name: id } });

function setup() {
  const context = { mode: SyncMode.INCREMENTAL, sync_unit_id: 'sync-unit', extraction_start_time: { type: TimeValueType.WORKERS_NEWEST } };
  const state = {} as ExtractorState;
  const push = jest.fn();
  const adapter = { state, event: { payload: { event_context: context } }, getRepo: () => ({ push }) } as unknown as ExtractionAdapter<ExtractorState>;
  return { context, state, push, emit: (records: ReturnType<typeof tag>[]) => pushWorkspaceRecords(adapter, ItemType.TAGS, records) };
}

afterEach(() => jest.restoreAllMocks());

it('refreshes unchanged records after the staggered interval and honors explicit backfills', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(0);
  const { context, emit } = setup();
  expect(await emit([tag('a')])).toBe(1);
  clock.mockReturnValue(19 * hour);
  expect(await emit([tag('a')])).toBe(0);
  clock.mockReturnValue(24 * hour);
  expect(await emit([tag('a')])).toBe(1);
  context.extraction_start_time.type = TimeValueType.ABSOLUTE_TIME;
  expect(await emit([tag('a')])).toBe(1);
});

it('keeps state bounded and still uploads records beyond the limit', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(0);
  const { state, emit } = setup();
  const records = Array.from({ length: 1_025 }, (_, index) => tag(`tag-${index}`));
  expect(await emit(records)).toBe(1_025);
  expect(Object.keys(state.workspaceRecordCheckpoints!.tags!.entries)).toHaveLength(1_024);
  expect(await emit(records)).toBe(1);
  clock.mockReturnValue(24 * hour);
  pruneWorkspaceRecordCheckpoints(state);
  expect(state.workspaceRecordCheckpoints?.tags).toEqual({ entries: {}, count: 0 });
  expect(await emit([records[1_024]])).toBe(1);
});

it('retries a changed record when queuing it fails', async () => {
  const { push, emit } = setup();
  push.mockRejectedValueOnce(new Error('upload failed'));
  await expect(emit([tag('a')])).rejects.toThrow('upload failed');
  expect(await emit([tag('a')])).toBe(1);
});
