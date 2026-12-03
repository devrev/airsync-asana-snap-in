# Asana AirSync Connector

> **Maintenance rule:** This file and `docs/tdd.md` must be kept up to date with every code change. When you add, remove, rename, or restructure files, functions, record types, or fields — update both documents accordingly before finishing the task.

DevRev AirSync connector for Asana. Supports bidirectional synchronization: extraction (Asana → DevRev) of tasks, subtasks, users, tags, comments, attachments, links, groups (teams), group memberships, and access rules (project permissions), and loading (DevRev → Asana) of tasks, subtasks, comments, links, and attachments. Supports initial, incremental, and time-scoped syncs.

Runs as a **snap-in** (plug-in) on AWS Lambda using `@devrev/airsync-sdk` 2.3.0. The regular OAuth and PAT imports use an Asana project as the sync unit. The workspace import under development uses a service-account keyring and offers one sync unit for the selected Asana organization. The workspace path currently stops after discovery pending project-scoped authorization. Its reverse worker reads `default_reverse_sync_project` only for new top-level tasks. The workspace manifest entry leaves loading disabled.

## Key Concepts

- **AirSync / Airdrop**: DevRev's data synchronization framework for migrating and keeping data in sync between DevRev and external systems.
- **Snap-in**: A plug-in deployed to AWS Lambda. Max execution time is 15 minutes (hard timeout); the SDK sends a soft timeout signal at ~10-13 minutes so the worker can save state and exit gracefully.
- **`@devrev/airsync-sdk` SDK**: The core SDK this connector is built on. Public npm package and open-source repo at https://github.com/devrev/adaas-sdk. Handles state persistence between Lambda invocations, file uploads (artifacts), worker orchestration (main thread + worker threads), attachment streaming, event handling, and the AirSync control protocol. Key exports used by this connector: `spawn`, `processExtractionTask`, `processLoadingTask`, `ExtractionAdapter`, `LoadingAdapter`, `TaskResult`, `AirSyncEvent`, `EventType`, `SyncMode`, `RepoInterface`, `NormalizedItem`, `NormalizedAttachment`.
- **Extraction (forward sync)**: Pulling data from Asana into DevRev.
- **Loading (reverse sync)**: Pushing data from DevRev back to Asana. Supports tasks, subtasks, comments, links, and attachments.
- **External Sync Unit (ESU)**: The project selected for a regular import, or the organization selected for workspace discovery.
- **Sync run**: One end-to-end extract-transform-load execution of a sync unit, comprised of sequential phases.
- **Initial sync**: The first sync run, triggered manually by the user. Extracts all data from the selected Asana project. Includes the ESU extraction phase.
- **Incremental (1-way) sync**: Any sync after the initial. Only extracts data created or updated within the time window defined by the platform's `extract_from` and `extract_to` event parameters, using Asana's `modified_since` API parameter (lower bound) and client-side filtering (upper bound).
- **2-way sync**: A reverse sync run from DevRev back to the external system (loading phases).
- **Time-scoped sync**: Extraction within a custom time window, configured via `extract_from` and `extract_to` event parameters. The platform resolves these from `extraction_start_time` and `extraction_end_time`. Tasks use Asana's `modified_since` API parameter for the lower bound; the upper bound is applied client-side. Subtasks, comments, and attachments are filtered client-side on both bounds.
- **Domain mapping**: Field-level mapping between Asana and DevRev entities, defined in `initial_domain_mapping.json`. Installed with the snap-in and configurable by end users during import.
- **External domain metadata**: A JSON schema (`external_domain_metadata.json`) describing the external system's domain model — record types, fields, enums, references, stage diagrams, and more.

## Event-Driven Architecture

The snap-in is triggered by JSON events sent by the AirSync backend. Each event follows the `AirSyncEvent` structure from `@devrev/airsync-sdk`. Based on `event.payload.event_type`, different phases of extraction or loading are executed.

### Extraction event types and phases (in order)

| Event Type | Worker File | When |
|---|---|---|
| `START_EXTRACTING_EXTERNAL_SYNC_UNITS` | `external-sync-units-extraction.ts` | Initial sync only |
| `START_EXTRACTING_METADATA` | `metadata-extraction.ts` | Every sync |
| `START_EXTRACTING_DATA` / `CONTINUE_EXTRACTING_DATA` | `data-extraction.ts` | Every sync |
| `START_EXTRACTING_ATTACHMENTS` / `CONTINUE_EXTRACTING_ATTACHMENTS` | `attachments-extraction.ts` | Every sync |

### Loading event types and phases (in order)

| Event Type | Worker File | When |
|---|---|---|
| `START_LOADING_DATA` / `CONTINUE_LOADING_DATA` | `load-data.ts` | Every 2-way sync |
| `START_LOADING_ATTACHMENTS` / `CONTINUE_LOADING_ATTACHMENTS` | `load-attachments.ts` | Every 2-way sync |

### Response events emitted by the snap-in

Each worker returns a `TaskResult`; the SDK emits exactly one response event per invocation:

- `*_DONE` — phase completed successfully
- `*_PROGRESS` — runtime limit reached; AirSync will restart the snap-in immediately with a `*_CONTINUE` event
- `*_DELAY` — rate-limited by external system; AirSync will restart after the specified delay (seconds). Exists for metadata, data and attachment extraction, and data/attachment loading. External-sync-unit extraction has no delay or progress event and returns success or error
- `*_ERROR` — phase failed

### Execution flow

```mermaid
flowchart LR
    AirSync["AirSync Backend"] -->|"Event (JSON)"| Lambda["AWS Lambda"]
    Lambda --> FF["functionFactory"]
    FF -->|"extraction"| ExtRun["extraction/index.ts"]
    FF -->|"loading"| LoadRun["loading/index.ts"]
    ExtRun -->|"spawn()"| Worker["Worker Thread"]
    Worker -->|"processExtractionTask() / processLoadingTask()"| Task["task()"]
    Task -->|"API calls"| Asana["Asana API"]
    Task -->|"TaskResult via SDK"| AirSync
```

1. **Entry point**: `code/src/index.ts` exports `functionFactory` from `function-factory.ts`, which maps `"extraction"` and `"loading"` to their respective `run` functions.
2. **Extraction orchestrator**: `extraction/index.ts` iterates over events and calls `spawn()` from the SDK, passing `initialState`, `initialDomainMapping`, and `baseWorkerPath`. The SDK routes to the correct worker file based on the event type.
3. **Workers**: Extraction workers register with `processExtractionTask()` and loading workers with `processLoadingTask()`. Their task receives a phase-specific adapter and returns a `TaskResult` with success, progress, delay, or error status. The SDK handles event emission and timeout defaults. Extraction adapters expose repos and attachment streaming; loading adapters expose item and attachment loading.
4. **Data flow**: Data fetched from Asana is normalized (Asana format to DevRev format) and pushed to repos via `adapter.getRepo(itemType)?.push(items)`. The SDK uploads repo contents as JSONL artifacts to the AirSync platform.

During data extraction, attachment descriptors follow the owning task, subtask, or comment type's `extract_attachments` flag in the platform extraction scope. An absent parent flag uses the SDK's legacy attachment selection, including its initial-state fallback. The `attachments` repository queues those descriptors for the streaming worker.

When extraction has a lower time bound, a task's story request can be skipped if its own `modified_at` predates the window and it has no eligible in-window file needing owner resolution. Each descendant is evaluated independently.

## Repository Structure

```
airsync-asana-snap-in/
├── manifest.yaml                    # Snap-in manifest (functions, keyrings, imports)
├── docs/
│   ├── prd.md                       # Product requirements document
│   └── tdd.md                       # Technical design document
├── code/
│   ├── package.json
│   ├── tsconfig.json                # Path aliases: @utils/*, @asana/*, @functions/*
│   ├── jest.config.js
│   ├── .env.example
│   ├── scripts/
│   │   ├── deploy.sh                # Deploy (local ngrok or Lambda)
│   │   ├── create-keyring.sh        # Create OAuth developer keyring
│   │   └── cleanup.sh               # Remove snap-in packages/versions
│   ├── src/
│   │   ├── index.ts                 # Entry point — exports functionFactory
│   │   ├── function-factory.ts      # Maps "extraction" and "loading" to run functions
│   │   ├── asana/
│   │   │   ├── api-client/
│   │   │   │   ├── index.ts           # AsanaClient — REST API methods (read + write)
│   │   │   │   └── generated/         # Auto-generated Asana API client (DO NOT EDIT)
│   │   │   ├── constants.ts            # Item types, link types, MAX_SUBTASK_DEPTH, custom field types
│   │   │   ├── types.ts               # Asana type definitions
│   │   │   ├── data-normalization.ts   # Asana → DevRev normalizers
│   │   │   ├── data-denormalization.ts # DevRev → Asana denormalizers
│   │   │   ├── domain-mapping.ts              # Selects the mapping's import slug
│   │   │   ├── initial_domain_mapping.json    # Field-level mapping config
│   │   │   └── external_domain_metadata.json  # External domain metadata schema
│   │   ├── functions/
│   │   │   ├── extraction/
│   │   │   │   ├── index.ts         # Extraction orchestrator (spawn + initialState)
│   │   │   │   └── workers/
│   │   │   │       ├── external-sync-units-extraction.ts
│   │   │   │       ├── metadata-extraction.ts
│   │   │   │       ├── data-extraction.ts
│   │   │   │       └── attachments-extraction.ts
│   │   │   └── loading/
│   │   │       ├── index.ts         # Loading orchestrator (spawn + initialState)
│   │   │       ├── default-reverse-project.ts # Workspace destination lookup and state
│   │   │       └── workers/
│   │   │           ├── load-data.ts         # Task, subtask, comment, link loading
│   │   │           └── load-attachments.ts  # Attachment upload to Asana
│   │   ├── utils/
│   │   │   ├── data-helpers.ts      # Core extraction: users, tags, groups, tasks, subtasks, comments, state prep
│   │   │   ├── attachment-helpers.ts # Attachment text parsing and extraction from tasks/comments
│   │   │   ├── field-extraction-helpers.ts  # Pure data transformation: timestamps, custom fields, section extraction
│   │   │   ├── metadata-helpers.ts  # Custom field and section metadata
│   │   │   ├── external-sync-units-helpers.ts  # Project listing and ESU building
│   │   │   ├── permissions-helpers.ts # Project membership → access rules extraction
│   │   │   ├── rich-text-helpers.ts  # Bidirectional rich text: Asana HTML ↔ AirSync rich text
│   │   │   ├── loading-helpers.ts   # Loading error handling, ID resolution via mappers
│   │   │   └── serialize-error.ts   # Error serialization
│   └── test/                        # Local test server (Express on port 8000)
│       ├── main.ts
│       ├── runner.ts
│       ├── types.ts
│       └── http_client.ts
```

`code/src/asana/api-client/generated/` is auto-generated from the Asana OpenAPI spec via `npm run api-gen`. Do not edit these files manually.

## Entities Extracted

| Asana Entity | DevRev Entity | Record Type / Notes |
|---|---|---|
| Task | Issue (Work) | `ext_object_type: "Task"` |
| Subtask | Issue (Work) | `ext_object_type: "Subtask"`, max depth 2 (`MAX_SUBTASK_DEPTH`) |
| User | Dev User | Mapped by email, read-only |
| Tag | Tag | Workspace-level tags |
| Comment (Story) | Comment | Asana stories with `type === 'comment'`; loading creates comments and attempts updates through the stories API |
| Attachment | Attachment | Streamed via `adapter.streamAttachments()`; includes inline images from `html_notes` |
| Link | Link | `is_parent_of` (task → subtask) and `is_dependent_on` (task dependencies) |
| Team | Group | Workspace-level teams extracted as DevRev groups |
| Team Membership | Object Member | One record per team with all member user GIDs |
| Project Membership | Access Rule | One access rule per distinct access level (admin, editor, commenter, viewer) |

## Key Files Reference

| File | Purpose |
|---|---|
| `code/src/asana/api-client/index.ts` | `AsanaClient` class — all Asana REST API calls (read + write: tasks, subtasks, users, tags, custom fields, stories, sections, projects, attachments incl. `getAttachment` for fresh download URLs, dependencies). Includes built-in HTTP retry logic (3 retries; exponential backoff 2s/4s/8s for network errors and 5xx; 429s are not retried). |
| `code/src/asana/types.ts` | Asana type definitions — re-exports from generated API types plus local types (`AsanaAttachment`, `AsanaLink`, `ListResponse`, `PaginatedRequest`) |
| `code/src/asana/data-normalization.ts` | Normalizer functions that convert Asana objects to DevRev `NormalizedItem` / `NormalizedAttachment` format |
| `code/src/asana/data-denormalization.ts` | Denormalizer functions that convert DevRev data back to Asana API format (`denormalizeTask`, `denormalizeComment`, `denormalizeLink`) |
| `code/src/asana/initial_domain_mapping.json` | Field-level mapping configuration between Asana and DevRev (forward and reverse, transformation methods) |
| `code/src/asana/external_domain_metadata.json` | Base metadata schema describing Asana's domain model for AirSync |
| `code/src/functions/extraction/index.ts` | Extraction orchestrator — defines `ExtractorState`, `initialState`, calls `spawn()` |
| `code/src/functions/extraction/workers/*.ts` | Individual extraction workers (one per phase) |
| `code/src/functions/loading/index.ts` | Loading orchestrator — defines `LoaderState`, calls `spawn()` |
| `code/src/functions/loading/default-reverse-project.ts` | Resolves and validates the workspace task destination, saving its GID and an in-progress name lookup in `LoaderState` |
| `code/src/functions/loading/workers/load-data.ts` | Data loading worker — creates/updates tasks, subtasks, comments, and links in Asana via `adapter.loadItemTypes()` |
| `code/src/functions/loading/workers/load-attachments.ts` | Attachment loading worker — downloads from DevRev and uploads to Asana via multipart form |
| `code/src/utils/data-helpers.ts` | Core extraction logic: `extractUsers`, `extractTags`, `extractGroups`, `extractTasks`, subtask/comment/link extraction, pagination (incl. expired-offset recovery via `isExpiredPaginationTokenError`), `prepareStateForExtraction` |
| `code/src/utils/field-extraction-helpers.ts` | Pure data transformation: `toTimestamp`, `toDateOnly`, `extractCustomFields`, `extractSectionFromMemberships` |
| `code/src/utils/attachment-helpers.ts` | Attachment text parsing: `extractInlineAttachmentGids`, `extractAttachmentGidFromCommentText`, `stripAssetUrlsFromText`, `extractAttachmentsFromTask` |
| `code/src/utils/permissions-helpers.ts` | `extractPermissions` — fetches project memberships and produces access rule records per access level |
| `code/src/utils/incremental-records.ts` | Upload filtering and bounded per-record checkpoints for users, tags, groups and group memberships |
| `code/src/utils/metadata-helpers.ts` | Metadata enrichment: custom field type mapping, section fetching, stage diagram building |
| `code/src/utils/external-sync-units-helpers.ts` | Project listing and ESU construction with task counts |
| `code/src/utils/rich-text-helpers.ts` | Bidirectional rich text conversion: `parseAsanaRichText` (Asana HTML → AirSync rich text for extraction), `serializeToAsanaHtml` and `serializeToPlainText` (AirSync rich text → Asana HTML/plain text for loading) |
| `code/src/utils/loading-helpers.ts` | `handleLoadingError` (429 → delay status, others → error record), `resolveExternalId` (DevRev ID → Asana GID via mappers) |
| `code/src/asana/constants.ts` | Item type enums (incl. `GROUPS`, `GROUP_MEMBERSHIPS`, `ACCESS_RULES`), link type constants, access level constants, `MAX_SUBTASK_DEPTH = 2` |
| `manifest.yaml` | Snap-in manifest — functions (`extraction`, `loading`), keyrings (OAuth2 + PAT), imports, service account scopes |

## State Management

State persists across Lambda invocations via the SDK. The connector defines `ExtractorState` in `code/src/functions/extraction/index.ts`:

```typescript
interface ExtractorState {
  lastEmittedAccessRules?: { fingerprint: string; emittedAtMs: number };
  workspaceRecordCheckpoints?: WorkspaceRecordCheckpoints;
  users:             { completed: boolean; offset: string; total: number };
  tasks:             { completed: boolean; offset: string; total: number; lastExtractedTaskIndex: number };
  tags:              { completed: boolean; offset: string; total: number };
  subtasks:          { completed: boolean; total: number };
  comments:          { completed: boolean; total: number };
  attachments:       { completed: boolean; total: number };
  links:             { completed: boolean; total: number };
  groups:            { completed: boolean; offset: string; total: number };
  group_memberships: { completed: boolean; total: number };
  access_rules:      { completed: boolean; total: number; scan?: PermissionScan };
}
```

- **`completed`**: Whether extraction for this entity type is finished.
- **`offset`**: Asana pagination token for resuming where extraction left off.
- **`total`**: Running count of extracted items.
- **`lastExtractedTaskIndex`**: Index within a page of tasks for resuming after timeout mid-page.

The SDK persists connector state automatically when it sends the task response; SDK bookkeeping is stored separately. Upgrade between runs after v1 workers finish. Once v2 persists state, rollback requires a verified saved v1 state with the v1 connector, or explicit reset/reinitialization and reimport; draining alone does not restore v1 compatibility. On the next invocation, state is restored so extraction can resume. The `prepareStateForExtraction` function in `data-helpers.ts` resets entity progress for incremental syncs. Time-scoped extraction bounds (`extract_from` and `extract_to`) are read directly from `adapter.event.payload.event_context` — they are not stored in state.

Access rules are extracted as a separate step after tasks, with their own scope and completion check. On timeout or rate limit, the connector saves the next cursor and spill artifact IDs for fully read pages. A continuation resumes that scan without rerunning completed tasks. Expired pagination or changed project visibility restarts the snapshot. Malformed pages fail the step before any replacement is written.

The access-rule fingerprint, emission time, and run identity persist across incremental runs. Each run still reads the source grants. An ordinary incremental run suppresses an unchanged snapshot only after the exact previous run reports full policy application without reported errors, and only until the staggered 20–24 hour refresh interval expires. Failed, missing, or unreadable results keep the snapshot eligible for replay on the next run. Initial syncs and explicit backfills emit the full nonempty snapshot. An empty set invalidates the fingerprint, and existing grants can remain because AirSync does not support an empty unified policy replacement snapshot.

Ordinary incremental runs still list users, tags, groups and group memberships, but only upload changed, new, or due-for-refresh records and dependents of groups being uploaded. A group upload invalidates its membership checkpoint and any policy checkpoint that references the group. The connector keeps up to 1,024 hashed record checkpoints per type and refreshes each after the sync unit's staggered 20–24 hour interval. Uncached records always upload. Initial syncs and explicit backfills still send every selected record. Membership records remain add-only, and a timeout mid-team leaves that team pending.

## Asana API and Error Handling

- **Base URL**: `https://app.asana.com/api/1.0`
- **Authentication**: Bearer token from `event.payload.connection_data.key` (works for both OAuth and PAT)
- **Workspace**: `event.payload.connection_data.org_id`
- **Project (sync unit)**: `event.payload.event_context.external_sync_unit_id`
- **Pagination**: All list endpoints use offset-based pagination with page size 100
- **Rate limiting (429)**: Never retried in-process, since waiting on `Retry-After` could push the worker past the Lambda hard timeout. `handleExtractionError` in `data-helpers.ts` returns `{ delay }` (Asana's `Retry-After`, or 60s if missing) and the worker returns `{ status: 'delay', delaySeconds }` so the SDK sends the phase delay event and the platform reschedules; external-sync-unit extraction has no delay event, so a 429 there fails the phase with a retry hint.
- **Retries**: The HTTP client retries up to 3 times for network errors and 5xx responses, with exponential backoff (2s, 4s, 8s). 4xx errors, including 429, are not retried.

## Development Workflow

### Prerequisites

Node.js 20+, [DevRev CLI](https://developer.devrev.ai/snap-in-development/references/cli-install), [jq](https://stedolan.github.io/jq/download/), [ngrok](https://ngrok.com/download) (for local development).

### Commands

All commands run from the `code/` directory unless otherwise noted.

| Command | Description |
|---|---|
| `npm ci` | Install dependencies |
| `npm run build` | Compile TypeScript (`rimraf dist && tsc && tsc-alias`) |
| `npm run package` | Build and create `build.tar.gz` for Lambda deployment |
| `npm run deploy` | Interactive deploy (local via ngrok or Lambda) |
| `npm run test` | Run Jest unit tests |
| `npm run test:server` | Start local dev server with `AIRSYNC_LOCAL_DEVELOPMENT=1` (Express on port 8000 with nodemon) |
| `npm run lint` / `npm run lint:fix` | ESLint |
| `npm run api-gen` | Regenerate Asana API client from OpenAPI spec |
| `npm run create-keyring` | Create OAuth developer keyring in DevRev |
| `npm run cleanup` | Remove snap-in packages/versions |

### Dependency security

Run `snyk test --dev` for the complete dependency tree and `snyk test` for production dependencies. The lockfile pins patched Handlebars, qs, and cross-spawn releases. npm overrides select patched glob and minimatch releases for development tools whose declared ranges still resolve to affected versions. The scoped `get-uri` override selects `basic-ftp` 6.2.4 or newer. Remove these overrides when the parent packages resolve patched versions themselves.

### Marketplace workflows

`.github/workflows/create-marketplace-submission.yml` submits to DEV after a PR labeled `marketplace-submission` merges into `main`. `.github/workflows/promote-marketplace-submission.yml` handles `/promote dev`, `/promote qa`, and `/promote prod` on merged PRs. Both call `.github/workflows/submit-marketplace.yml` to package the merge commit and submit it. See [marketplace release setup](docs/tdd.md#marketplace-release-workflows) for credentials and configuration.

### Path Aliases

The project uses TypeScript path aliases configured in `tsconfig.json`:

- `@utils/*` → `./src/utils/*`
- `@asana/*` → `./src/asana/*`
- `@functions/*` → `./src/functions/*`

These are resolved at build time by `tsc-alias` and mapped in `jest.config.js` for tests.

## Testing

Workspace routing tests exercise discovery and write guards in Jest, with additional end-to-end worker scenarios against the real SDK and a mock Asana HTTP server.

- **Tests**: 21 test files in `code/src/**/*.test.ts` covering API client, data normalization, data denormalization, data helpers, attachment helpers, field extraction helpers, metadata helpers, permissions helpers, rich text helpers, external sync units helpers, error serialization, loading helpers, loading orchestrator, load data worker, load attachments worker, and extraction workers (ESU, metadata, data, attachments).
- **Framework**: Jest with `ts-jest` preset, path aliases mapped in `jest.config.js`.
- **Coverage reporting**: Jest uses V8 coverage to produce valid source paths with `ts-jest`. `.github/workflows/ci.yml` uploads `code/coverage/lcov.info` to Coveralls on pull requests and pushes to `main`, using `GITHUB_TOKEN` and `code` as the source base path. Enable `devrev/airsync-asana-snap-in` in the Coveralls GitHub integration before expecting reports and PR checks. The README badge displays coverage for `main`.
- **SDK migration integration**: `code/src/sdk-migration.integration.test.ts` runs real worker threads and SDK callbacks against local HTTP servers. It checks retries, metadata failures, rate-limit seconds, timeout state/resume, mapper null/error handling and reverse-sync create/update. Only the Asana base URL is redirected; no credentials or live system access are needed.
- **Policy replay coverage**: `code/src/utils/policy-replay.test.ts` tests the loader confirmation decision in the Jest process with a mocked sync-history request.
- **Local integration testing**: Set `AIRSYNC_LOCAL_DEVELOPMENT=1` to enable SDK local logging and artifact copies. The local runner has a direct `@devrev/typescript-sdk` development dependency. Test server in `code/test/` (Express on port 8000) simulates the AirSync platform for local development with ngrok.

## Important Constraints and Gotchas

- **Lambda timeout**: Max 15 minutes. The SDK sends a soft timeout at ~10-13 minutes. Workers return progress on timeout; the SDK saves state and supplies the default timeout response.
- **Subtask depth**: Limited to 2 levels (`MAX_SUBTASK_DEPTH`) due to DevRev link depth constraints. Tasks → subtasks → sub-subtasks.
- **Attachment URLs expire**: Asana `download_url` values expire in ~2 minutes. The attachments worker fetches a fresh URL via `getAttachment(gid)` right before each download; the URL stored at data extraction time is never used. Batch size is 10 to avoid exhausting Lambda sockets/DNS.
- **Pagination tokens expire**: A saved `offset` can be rejected with 400 `pagination token has expired` on a later invocation. `fetchPageRecoveringExpiredOffset` in `data-helpers.ts` resets the listing to the first page instead of failing.
- **Comment loading**: Creates and updates comments through the stories API; failed updates return per-item errors.
- **Generated code**: `code/src/asana/api-client/generated/` is auto-generated from the Asana OpenAPI spec. Do not edit manually; regenerate with `npm run api-gen`.
- **429 handling**: Rate limit responses are never retried in-process. Metadata, data, attachment and loading phases return delay results derived from `handleExtractionError`/`handleLoadingError`; the SDK emits the phase delay event. External-sync-unit extraction has no delay event (SDK limitation), so a 429 there fails the phase and the user retries later.
- **Metadata timeout**: The SDK returns metadata progress on soft timeout. The phase keeps no state, so `CONTINUE_EXTRACTING_METADATA` rebuilds the metadata from scratch.
- **State size**: Snap-in state must be smaller than 1 MB (~500,000 characters).
- **Single response**: Each worker invocation returns one `TaskResult`; the SDK sends its response to AirSync.

## Related Documentation

### Internal

- `docs/prd.md` — Product requirements document
- `docs/tdd.md` — Technical design document (data mapping, API endpoints, limitations)
- `README.md` — Setup, authentication (PAT/OAuth), deployment instructions

### `@devrev/airsync-sdk` SDK

- **npm**: https://www.npmjs.com/package/@devrev/airsync-sdk
- **GitHub** (source, types, tests, examples): https://github.com/devrev/adaas-sdk

### Asana API

- https://developers.asana.com/reference/rest-api-reference

### DevRev AirSync Documentation

Primary reference for the framework: https://developer.devrev.ai/airsync

All subpages (each has a "Copy Markdown" button for easy reference):

**Getting Started:**

- `/getting-started` — Fundamental concepts: sync unit, sync run, forward/reverse sync, initial sync, incremental (1-way) sync, 2-way sync, time-scoped sync.
- `/snap-in-template` — Starter template structure, SDK features (type definitions, error/timeout support, artifact management, state handling, event management).
- `/local-development` — Local dev setup with ngrok, test server, initial sync walkthrough, event-driven communication with the AirSync platform.
- `/manifest` — `manifest.yaml` configuration: functions, keyrings (secret/OAuth2), connection types, subdomain handling, organization data, imports.

**Extraction (forward sync):**

- `/extraction-phases` — Extraction lifecycle overview, `processExtractionTask`/`spawn` usage, state management across invocations, four phases (ESU, metadata, data, attachments).
- `/external-sync-units-extraction` — ESU phase: listing sync units with id/name/description/item_count, event types (`START_EXTRACTING_EXTERNAL_SYNC_UNITS`, `EXTERNAL_SYNC_UNIT_EXTRACTION_DONE`, `EXTERNAL_SYNC_UNIT_EXTRACTION_ERROR`), initial sync only.
- `/metadata-extraction` — `external_domain_metadata.json` schema: record types, categories, fields (text/enum/reference/rich_text/timestamp/etc.), collections, stage diagrams, custom link types, field attributes (`is_read_only`/`is_required`/etc.), validation with chef-cli, `infer-metadata` command.
- `/initial-domain-mapping` — Field mapping between external and DevRev schemas via Chef UI or MCP; category-based defaults, multiple mapping options, blueprint apply/merge workflow, custom object mapping.
- `/data-extraction` — Data extraction phase: event types (`START_EXTRACTING_DATA`, `CONTINUE_EXTRACTING_DATA`, `DATA_EXTRACTION_PROGRESS`, `DATA_EXTRACTION_DELAYED`, `DATA_EXTRACTION_DONE`, `DATA_EXTRACTION_ERROR`), repos and `push()`, normalization rules (timestamps, nulls, references, multiselect), state handling, Lambda timeout (soft 10min / hard 13min), time-scoped syncs with `extract_from` and `extract_to`, special error events (`USER_DELETED`/`EXTERNAL_SYNC_UNIT_DEACTIVATED`/`DELETED`).
- `/extract-attachments` — Attachments extraction phase: event types, `streamAttachments` API with `stream` function and `batchSize`, default vs custom implementation.
- `/customize-attachment-processing` — Custom attachment processing: reducer/iterator pattern for URL refresh, grouping, re-fetching expired URLs, `processAttachment` API.

**Loading (reverse sync):**

- `/loading-phases` — Loading lifecycle overview: load data and load attachments phases, separate `LoaderState`, state handling, creating items in DevRev for 2-way sync.
- `/load-data` — Load data phase: `loadItemTypes` API with ordered item types, `create`/`update` functions for denormalization and HTTP calls, rate limiting, event types (`START_LOADING_DATA`/`CONTINUE_LOADING_DATA`/`DATA_LOADING_DONE`).
- `/load-attachments` — Load attachments phase: `loadAttachments` API with `create` function, event types (`START_LOADING_ATTACHMENTS`/`CONTINUE`/`DONE`).

**Advanced:**

- `/object-mappers` — Sync mapper records: bidirectional lookup table between external IDs and DevRev entity IDs, `adapter.mappers` API (`getByExternalId`, `getByTargetId`, `create`, `update`), essential for loading and relationship management.
- `/mcp` — MCP integration for AI-assisted initial domain mapping creation via `chef-cli mcp initial-mapping`; Cursor/Claude Code setup, available operations.
- `/faq` — Common issues: deployment conflicts, token expiration, metadata tips (record types, categories, integers, collections, structs, custom fields), chef-cli version compatibility.

**Data Model:**

- `/supported-object-types` — DevRev object types available for mapping (issues, tickets, conversations, articles, custom objects, etc.) and their supported fields.
- `/data-model/rich-text-fields` — Rich text format: markdown arrays with mention objects (`ref_type`, `id`, `fallback_record_name`), article importing with inline attachments (artifact references) and article cross-links.
- `/data-model/mapping-reasons` — Transformation methods reference: `use_directly`, `make_custom_stages`, `map_enum`, `use_rich_text`, `use_fixed_value`, `use_raw_jq`, `make_constrained_simple_value`, `reference_custom_field`, `construct_text_field`, etc.; reasons why certain mappings may be unavailable (type mismatches, struct limitations, link restrictions).
