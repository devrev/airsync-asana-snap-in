import { createMockEvent } from '@devrev/airsync-sdk';
import axios from 'axios';

import { PolicyCheckpoint, wasPolicyApplied } from './policy-replay';

jest.mock('axios');

describe('wasPolicyApplied', () => {
  const post = jest.mocked(axios.post);
  const endpoint = 'https://devrev.example.test';
  const syncUnit = 'sync-unit';
  const currentRun = 'current-run';
  const previousRun = 'previous-run';
  const token = 'service-account-token';
  const checkpoint: PolicyCheckpoint = {
    fingerprint: 'snapshot',
    emittedAtMs: 1000,
    runId: previousRun,
    itemCount: 2,
    groupKeys: [],
  };
  const policyOutcome = { type: 'authorizationPolicies', created_count: 2 };
  const completedRun = {
    progress: { state: 'completed' },
    report: { destination_items: [policyOutcome] },
  };

  function event() {
    return createMockEvent(endpoint, {
      context: { secrets: { service_account_token: token } },
      payload: { event_context: { sync_unit: syncUnit, run_id: currentRun } },
    });
  }

  function historyEntry(runId: string, runOverrides: Record<string, unknown> = {}) {
    return {
      id: `don:integration:test:sync_history/${runId}`,
      sync_run: { ...completedRun, ...runOverrides },
    };
  }

  beforeEach(() => post.mockReset());

  it('confirms the exact prior run when its created and updated counts cover the whole snapshot', async () => {
    const report = {
      destination_items: [
        { type: 'issues', created_count: 10 },
        { type: 'authorizationPolicies', created_count: 1, failed_count: 0 },
        { type: 'authorizationPolicies', updated_count: 1 },
      ],
    };
    post.mockResolvedValue({
      data: {
        sync_history: [
          historyEntry(currentRun, { progress: { state: 'in_progress' } }),
          historyEntry(previousRun, { report }),
        ],
      },
    });

    await expect(wasPolicyApplied(event(), checkpoint)).resolves.toBe(true);
    expect(post).toHaveBeenCalledWith(
      `${endpoint}/internal/airdrop.sync-units.history`,
      { id: syncUnit, limit: 10, sort_by: ['started_at:desc'] },
      { headers: { Authorization: token }, timeout: 5000, maxRedirects: 0 }
    );
  });

  it.each([
    { name: 'no history', history: undefined },
    { name: 'a different run with a similar ID', history: historyEntry(`other-${previousRun}`) },
    { name: 'a run still in progress', history: historyEntry(previousRun, { progress: { state: 'in_progress' } }) },
    {
      name: 'a cleanup error',
      history: historyEntry(previousRun, { error_set: [{ short_message: 'Failed to delete a policy' }] }),
    },
    { name: 'a completed run without a report', history: historyEntry(previousRun, { report: undefined }) },
    {
      name: 'no policy outcome',
      history: historyEntry(previousRun, { report: { destination_items: [{ type: 'issues', created_count: 2 }] } }),
    },
    {
      name: 'a partial policy apply',
      history: historyEntry(previousRun, { report: { destination_items: [{ ...policyOutcome, created_count: 1 }] } }),
    },
    {
      name: 'a failed policy apply even with a matching success count',
      history: historyEntry(previousRun, { report: { destination_items: [{ ...policyOutcome, failed_count: 1 }] } }),
    },
  ])('keeps replay enabled for $name', async ({ history }) => {
    post.mockResolvedValue({ data: history ? { sync_history: [history] } : {} });

    await expect(wasPolicyApplied(event(), checkpoint)).resolves.toBe(false);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: 'read permission is denied', error: { response: { status: 403 } } },
    { name: 'the request times out', error: new Error('History request timed out') },
  ])('keeps replay enabled when $name', async ({ error }) => {
    post.mockRejectedValue(error);

    await expect(wasPolicyApplied(event(), checkpoint)).resolves.toBe(false);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('reuses a confirmed checkpoint without another history request', async () => {
    await expect(wasPolicyApplied(event(), { ...checkpoint, applied: true })).resolves.toBe(true);
    expect(post).not.toHaveBeenCalled();
  });

  it('keeps replay enabled for a legacy checkpoint without an emitting run or item count', async () => {
    const { fingerprint, emittedAtMs } = checkpoint;

    await expect(wasPolicyApplied(event(), { fingerprint, emittedAtMs })).resolves.toBe(false);
    expect(post).not.toHaveBeenCalled();
  });

  it('does not request confirmation of the current run', async () => {
    await expect(wasPolicyApplied(event(), { ...checkpoint, runId: currentRun })).resolves.toBe(false);
    expect(post).not.toHaveBeenCalled();
  });
});
