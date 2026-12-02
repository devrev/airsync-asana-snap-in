import { createHash } from 'node:crypto';
import { EventContext, ExtractionAdapter, NormalizedItem, SyncMode, TimeValueType } from '@devrev/airsync-sdk';

import { ItemType } from '@asana/constants';

import type { ExtractorState } from '../functions/extraction';

type WorkspaceRecordType = typeof ItemType.USERS | typeof ItemType.TAGS | typeof ItemType.GROUPS | typeof ItemType.GROUP_MEMBERSHIPS;
type RecordCheckpoint = [fingerprint: string, emittedAtMs: number];

export type WorkspaceRecordCheckpoints = Partial<Record<WorkspaceRecordType, {
  entries: Record<string, RecordCheckpoint>;
  count: number;
}>>;

const MAX_RECORDS_PER_TYPE = 1_024;
const HOUR_MS = 60 * 60 * 1000;

/** Initial syncs and runs with explicit time bounds send every selected record. */
export function isOrdinaryIncrementalSync(context: EventContext): boolean {
  const { mode, extraction_start_time, extraction_end_time } = context;
  return mode === SyncMode.INCREMENTAL &&
    (!extraction_start_time || extraction_start_time.type === TimeValueType.WORKERS_NEWEST) &&
    (!extraction_end_time || extraction_end_time.type === TimeValueType.CURRENT_TIME);
}

export function refreshIntervalMs(syncUnitId: string): number {
  const offset = createHash('sha256').update(syncUnitId).digest().readUInt32BE();
  return 20 * HOUR_MS + (offset % (4 * HOUR_MS));
}

/** Expired checkpoints can be removed without suppressing a later upload. */
export function pruneWorkspaceRecordCheckpoints(state: ExtractorState): void {
  const now = Date.now();
  for (const cache of Object.values(state.workspaceRecordCheckpoints ?? {})) {
    for (const [key, [, emittedAtMs]] of Object.entries(cache.entries)) {
      if (now - emittedAtMs >= 24 * HOUR_MS) {
        delete cache.entries[key];
        cache.count--;
      }
    }
  }
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest().subarray(0, 16).toString('base64url');
}

/** Clear a checkpoint so the next selected scan can send a fresh copy. */
export function forgetWorkspaceRecord(state: ExtractorState, itemType: WorkspaceRecordType, id: string): void {
  const cache = state.workspaceRecordCheckpoints?.[itemType];
  const key = digest(id);
  if (!cache?.entries[key]) return;
  delete cache.entries[key];
  cache.count--;
}

/** Enqueue changed records and checkpoint the output before advancing the source cursor. */
export async function pushWorkspaceRecords(
  adapter: ExtractionAdapter<ExtractorState>,
  itemType: WorkspaceRecordType,
  records: NormalizedItem[]
): Promise<number> {
  if (!records.length) return 0;

  const context = adapter.event.payload.event_context;
  const incremental = isOrdinaryIncrementalSync(context);
  const now = Date.now();
  const interval = refreshIntervalMs(context.sync_unit_id);
  const caches = adapter.state.workspaceRecordCheckpoints ??= {};
  const cache = caches[itemType] ??= { entries: {}, count: 0 };
  const pending = new Map<string, RecordCheckpoint>();
  const changed: NormalizedItem[] = [];
  let count = cache.count;

  for (const record of records) {
    const key = digest(record.id);
    // Include the identity as well as payload; generated timestamps change on every scan.
    const fingerprint = digest(JSON.stringify([record.id, record.data]));
    const last = pending.get(key) ?? cache.entries[key];
    const age = last ? now - last[1] : Infinity;
    if (incremental && last?.[0] === fingerprint && age >= 0 && age < interval) continue;

    changed.push(record);
    if (!last && count >= MAX_RECORDS_PER_TYPE) continue;
    if (!last) count++;
    pending.set(key, [fingerprint, now]);
  }

  if (!changed.length) return 0;
  const repo = adapter.getRepo(itemType);
  if (!repo) throw new Error(`Asana ${itemType} extraction repository is unavailable.`);
  await repo.push(changed);
  // The SDK flushes buffered rows before persisting connector state.
  for (const [key, checkpoint] of pending) {
    cache.entries[key] = checkpoint;
  }
  cache.count = count;
  return changed.length;
}
