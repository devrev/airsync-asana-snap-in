import { AirSyncEvent, spawn } from '@devrev/airsync-sdk';

import { getInitialDomainMapping } from '@asana/domain-mapping';

export interface ReverseProjectSelection {
  selectionHash: string;
  workspaceGid: string;
}

export interface LoaderState {
  defaultReverseProject?: ReverseProjectSelection & { projectGid: string };
  defaultProjectSearch?: ReverseProjectSelection & { runId: string; offset?: string; projectGid?: string };
}

export const initialLoaderState: LoaderState = {};

const run = async (events: AirSyncEvent[]): Promise<void> => {
  for (const event of events) {
    await spawn<LoaderState>({
      event,
      initialState: initialLoaderState,
      initialDomainMapping: getInitialDomainMapping(event.payload.event_context.import_slug),
      baseWorkerPath: __dirname,
    });
  }
};

export default run;
