import { AirSyncDefaultItemTypes, type ExternalSyncUnit, processExtractionTask } from '@devrev/airsync-sdk';

import { AsanaClient } from '@asana/api-client';
import { ASANA_WORKSPACE_IMPORT_SLUG } from '@asana/constants';
import { describeAsanaError } from '@utils/asana-errors';
import { buildExternalSyncUnits, checkUserWorkspaceRole, fetchAllProjects } from '@utils/external-sync-units-helpers';
import { serializeError } from '@utils/serialize-error';

import type { ExtractorState } from '../index';

processExtractionTask<ExtractorState>({
  task: async ({ adapter }) => {
    adapter.initializeRepos([{ itemType: AirSyncDefaultItemTypes.EXTERNAL_SYNC_UNITS }]);

    const asanaClient = new AsanaClient(adapter.event);

    if (adapter.event.payload.event_context.import_slug === ASANA_WORKSPACE_IMPORT_SLUG) {
      try {
        const { data: { data: workspace } } = await asanaClient.getWorkspace();
        if (!workspace?.gid || workspace.gid !== asanaClient.workspaceId || !workspace.name || workspace.is_organization !== true) {
          return { status: 'error', error: { message: 'Select a valid Asana organization for the service-account import.' } };
        }
        const units: ExternalSyncUnit[] = [{ id: workspace.gid, name: workspace.name, description: 'Asana organization' }];
        await adapter.getRepo(AirSyncDefaultItemTypes.EXTERNAL_SYNC_UNITS)?.push(units);
        return { status: 'success' };
      } catch (error) {
        const result = describeAsanaError(error, 'workspace');
        return result.status === 'error' ? result : {
          status: 'error', error: { message: `Rate limited while verifying the Asana organization. Retry after ${result.delaySeconds} seconds.` },
        };
      }
    }

    await checkUserWorkspaceRole(asanaClient);

    let asanaProjects;
    try {
      asanaProjects = await fetchAllProjects(asanaClient);
    } catch (error) {
      // This phase has no *_DELAYED event, so a rate limit fails it and the user retries later.
      const failure = describeAsanaError(error, 'workspace');
      const delay = failure.status === 'delay' ? failure.delaySeconds : undefined;
      const message = delay !== undefined
        ? `Rate limited by Asana (HTTP 429) while listing projects. Retry in ${delay} seconds.`
        : `Error paginating projects list from Asana: ${serializeError(error)}`;
      return { status: 'error', error: { ...(failure.status === 'error' && failure.error), message } };
    }
    console.log(`Fetched ${asanaProjects.length} projects from Asana workspace. Building sync units...`);

    const externalSyncUnits = buildExternalSyncUnits(asanaProjects);
    console.log(`External sync unit extraction complete. ${externalSyncUnits.length} projects available for sync.`);

    await adapter.getRepo(AirSyncDefaultItemTypes.EXTERNAL_SYNC_UNITS)?.push(externalSyncUnits);
    return { status: 'success' };
  },
});
