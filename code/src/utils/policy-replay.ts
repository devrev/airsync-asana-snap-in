import { createHash } from 'node:crypto';
import type { AirSyncEvent } from '@devrev/airsync-sdk';
import axios from 'axios';

export interface PolicyCheckpoint {
  fingerprint: string;
  emittedAtMs: number;
  runId?: string;
  itemCount?: number;
  groupKeys?: string[];
  applied?: boolean;
}

interface PolicyOutcome {
  type?: string;
  created_count?: number;
  updated_count?: number;
  failed_count?: number;
}

interface SyncHistory {
  id: string;
  sync_run?: {
    progress?: { state?: string };
    error_set?: unknown[];
    report?: { destination_items?: PolicyOutcome[] };
  };
}

export function policyGroupKey(groupId: string): string {
  return createHash('sha256').update(groupId).digest().subarray(0, 16).toString('base64url');
}

/** Require a positive loader report for the exact run that emitted the snapshot. */
export async function wasPolicyApplied(event: AirSyncEvent, checkpoint: PolicyCheckpoint): Promise<boolean> {
  const { runId, itemCount, groupKeys, applied } = checkpoint;
  if (!runId || !itemCount || !groupKeys) return false;
  if (applied) return true;

  const { sync_unit: syncUnit, run_id: currentRun } = event.payload.event_context;
  const token = event.context?.secrets?.service_account_token;
  const endpoint = event.execution_metadata?.devrev_endpoint;
  if (!syncUnit || currentRun === runId || !token || !endpoint) return false;

  try {
    const url = new URL('/internal/airdrop.sync-units.history', endpoint);
    const { data } = await axios.post<{ sync_history?: SyncHistory[] }>(
      url.toString(),
      { id: syncUnit, limit: 10, sort_by: ['started_at:desc'] },
      { headers: { Authorization: token }, timeout: 5000, maxRedirects: 0 }
    );
    const history = data.sync_history?.find(({ id }) => id.endsWith(`:sync_history/${runId}`));
    const run = history?.sync_run;
    if (run?.progress?.state !== 'completed' || run.error_set?.length) return false;

    const policies = run.report?.destination_items?.filter(({ type }) => type === 'authorizationPolicies') ?? [];
    return policies.length > 0 &&
      policies.every(({ failed_count }) => (failed_count ?? 0) === 0) &&
      policies.reduce((count, item) => count + (item.created_count ?? 0) + (item.updated_count ?? 0), 0) === itemCount;
  } catch {
    // Older grants may omit the optional history permission. Missing evidence keeps replay enabled.
    return false;
  }
}
