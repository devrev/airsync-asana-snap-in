# Asana AirSync - Technical Design Document

| Field         | Value                                                                                      |
| :------------ | :----------------------------------------------------------------------------------------- |
| Solution name | Asana AirSync Connector                                                                    |
| Author        | Radovan Jorgić                                                                             |
| Status        | Beta — extraction (incl. permissions) and loading complete for all P0 record types         |
| Created On    | December 2025                                                                              |
| Repository    | [airsync-asana-snap-in](https://github.com/devrev/airsync-asana-snap-in)                   |
| PRD           | [docs/prd.md](../docs/prd.md)                                                              |

# 1. Product Overview

This document describes the AirSync connector for [Asana](https://asana.com/), enabling bidirectional synchronization between Asana and DevRev. The connector extracts tasks, subtasks, users, tags, comments, attachments, links (parent-child and dependency relationships), groups (teams), group memberships, and access rules (project permissions) from Asana projects into DevRev. Loading (DevRev -> Asana) supports tasks, subtasks, comments (create-only), links, and attachments.

**Reference Material:**

- PRD: [docs/prd.md](../docs/prd.md)
- Asana API docs: https://developers.asana.com/reference/rest-api-reference
- Asana API Explorer: https://developers.asana.com/docs/api-explorer

**Sync unit:** An Asana Project (selected by the user from a workspace).

## Workspace import under development

The `asana-service-account` keyring uses an Asana service-account bearer token and `GET /workspaces` to select an organization. The `airdrop-asana-workspace` import resolves that organization with `GET /workspaces/{workspace_gid}` and emits one external sync unit with the workspace GID. The extraction and loading entry points set the mapping install request's import slug explicitly because SDK 2.3.0 defaults to the first manifest import.

Workspace discovery is implemented. Metadata, data, and attachment workers stop before opening repositories for this import. The existing project policy grants access by record type across the sync unit. Reusing it for the workspace could apply one project's grants to another project's issues. The workspace data path needs project-conditioned grants and a live QA test with disjoint project members, a task shared across both projects, and a membership revocation. Test with both an authorized and an unauthorized DevRev user and verify that the org's default issue permissions preserve the separation.

The optional organization input `default_reverse_sync_project` sets the destination for new top-level Asana tasks. Enter an exact case-sensitive project name, an Asana project URL, or a numeric project GID. Use the URL or GID if multiple projects share a name or the organization is too large for Asana to list projects reliably. The loader checks that the project's GID belongs to the selected organization and that the project is active. It saves the GID against a hash of the setting before issuing the first create and checks that GID again on later worker invocations. A rename keeps routing to the saved GID. Use a URL or GID if worker state is reset and the original name has changed.

An unset, ambiguous, archived, or inaccessible destination fails workspace loading at the pending create. An Asana rate limit keeps the create pending and honors the retry delay. If Asana expires a saved name-search cursor, the loader restarts the search once without carrying forward a partial match. Mapped updates use their Asana task IDs. A workspace subtask requires a resolved Asana parent. Workspace task writes skip section assignments because assigning a section can add a task to another project. The workspace manifest entry leaves loading disabled until project-scoped authorization and the live forward and reverse flows are validated.

# 2. Technical Design

Runtime dependencies include `@devrev/airsync-sdk` 2.3.0 and Axios 1.21.1.

## 2.1 Authentication

Authentication is done via OAuth 2.0 (Authorization Code Grant) or Personal Access Token (PAT). Both are configured in `manifest.yaml`.

| Authentication | Type                     | Description                                                                                                                                                                              |
| :------------- | :----------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OAuth 2.0      | Authorization Code Grant | Authorize URL: `https://app.asana.com/-/oauth_authorize`, Token URL: `https://app.asana.com/-/oauth_token`. Refresh and revoke endpoints are configured. Scope: `default` (full access). |
| PAT            | Secret (Bearer token)    | Personal Access Token entered by the user. Verified via `GET /users/me`.                                                                                                                 |

Organization data (workspace) is resolved via `GET /workspaces` after authentication. For OAuth, the first workspace is selected (`.data[0]`). For PAT, all workspaces are available for selection (`.data[]`).

### 2.1.1 Permission and Visibility Behavior

Both OAuth tokens and PATs inherit the permissions of the **authorizing user**. The OAuth `default` scope grants the app permission to perform all API operations that the user can perform, but it does not elevate the user's access level within Asana. This means:

- A non-admin user will only see projects they are a member of. Private projects they have not been added to will not appear in the sync unit list.
- Guest users have even more restricted visibility — they may see zero projects by default.
- Workspace admins can see all projects in the workspace, including private ones.

**Recommendation:** Use a workspace admin account (or an [Asana Service Account](https://asana.com/guide/help/premium/service-accounts) on Enterprise plans) to authorize the connection. This ensures full project visibility across all projects in the workspace.

The connector performs a runtime check during ESU extraction by calling `GET /users/me/workspace_memberships` with `opt_fields=is_admin,is_guest`. If the authorizing user is not a workspace admin, a warning is logged indicating that some projects may not appear in the sync unit list. If the user is a guest, an additional warning is logged. This check is best-effort and does not block extraction if it fails.

## 2.2 Data Mapping

### 2.2.1 Record Type Mapping

| DevRev Object | Asana Object                    | Sync to DevRev | Sync to Asana | Notes                                                                                         |
| :------------ | :------------------------------ | :------------- | :------------ | :-------------------------------------------------------------------------------------------- |
| Issue (Work)  | Task                            | Yes            | Yes           | Primary work item. `ext_object_type` custom field set to "Task".                              |
| Issue (Work)  | Subtask                         | Yes            | Yes           | Child work item. `ext_object_type` custom field set to "Subtask". Create/update supported.    |
| Dev User      | User                            | Yes            | No            | Mapped by email. Read-only.                                                                   |
| Tag           | Tag                             | Yes            | No            | Workspace-level tags.                                                                         |
| Comment       | Comment (Story)                 | Yes            | Partial       | Asana stories. Create-only (Asana API does not support comment updates).                      |
| Attachment    | Attachment                      | Yes            | Yes           | Files extracted from task attachments. Loaded as external URL attachments.                    |
| Link          | Link (parent-child, dependency) | Yes            | Yes           | `is_parent_of` and `is_dependent_on` link types only. Other DevRev link types are not synced. |
| Group         | Team                            | Yes            | No            | Workspace teams extracted as DevRev groups. Forward-only.                                     |
| Object Member | Team Membership                 | Yes            | No            | One record per team with all member user GIDs. Forward-only.                                  |
| Access Rule   | Project Membership              | Yes            | No            | One access rule per distinct access level (admin, editor, commenter, viewer). Forward-only.   |

### 2.2.2 Task Field Mapping (tasks -> issue)

| DevRev Field              | Asana Field                        | Transformation                                       | Forward | Reverse |
| :------------------------ | :--------------------------------- | :--------------------------------------------------- | :------ | :------ |
| `title`                   | `name`                             | `use_directly`                                       | Yes     | Yes     |
| `body`                    | `description` (html_notes)         | `use_rich_text`                                      | Yes     | Yes     |
| `owned_by_ids`            | `assignee`                         | `use_as_array_value`                                 | Yes     | Yes     |
| `stage`                   | `section` (from memberships)       | `make_custom_stages` (dynamic from project sections) | Yes     | Yes     |
| `target_close_date`       | `due_date` (due_on / due_at)       | `use_directly`                                       | Yes     | Yes     |
| `target_start_date`       | `start_date` (start_on / start_at) | `use_directly`                                       | Yes     | Yes     |
| `created_by_id`           | `created_by`                       | `use_directly`                                       | Yes     | No      |
| `item_url_field`          | `permalink_url`                    | `use_directly`                                       | Yes     | No      |
| `priority`                | --                                 | `use_fixed_value` (P2)                               | Yes     | No      |
| `reported_by_ids`         | `followers`                        | `use_directly`                                       | Yes     | No      |
| `tags`                    | `tags`                             | `use_directly`                                       | Yes     | Yes     |
| `actual_close_date`       | `completed_at`                     | `use_directly`                                       | Yes     | No      |
| `applies_to_part_id`      | --                                 | `use_devrev_record` (product)                        | Yes     | No      |
| `completed`               | `completed`                        | (metadata only, bool)                                | Yes     | No      |
| `completed_by`            | `completed_by`                     | (metadata only, user ref)                            | Yes     | No      |
| `reported_by`             | `created_by`                       | (metadata only, user ref)                            | Yes     | No      |
| `actual_effort`           | `actual_time_minutes`              | (metadata only, float)                               | Yes     | No      |
| `resource_subtype`        | `resource_subtype`                 | (metadata only, enum)                                | Yes     | No      |
| `parent_task`             | `parent`                           | (metadata only, task ref)                            | Yes     | No      |
| Custom: `ext_object_type` | --                                 | `use_raw_jq` ("Task")                                | Yes     | No      |
| Custom fields             | `custom_fields`                    | Dynamic mapping by GID                               | Yes     | Yes     |

> **Note:** Fields marked "(metadata only)" are defined in `external_domain_metadata.json` and extracted into normalized data but do not have explicit entries in `initial_domain_mapping.json`. They are available for platform-level mapping. Bidirectional fields (`title`, `body`, `owned_by_ids`, `stage`, `target_close_date`, `target_start_date`, `tags`, custom fields) are configured in `initial_domain_mapping.json`.

### 2.2.3 Subtask Field Mapping (subtasks -> issue)

| DevRev Field              | Asana Field                        | Transformation                | Forward | Reverse |
| :------------------------ | :--------------------------------- | :---------------------------- | :------ | :------ |
| `title`                   | `name`                             | `use_directly`                | Yes     | Yes     |
| `body`                    | `description` (html_notes)         | `use_rich_text`               | Yes     | Yes     |
| `owned_by_ids`            | `assignee`                         | `use_as_array_value`          | Yes     | Yes     |
| `stage`                   | `completed_stage` (open/completed) | `make_custom_stages`          | Yes     | Yes     |
| `target_close_date`       | `due_date`                         | `use_directly`                | Yes     | Yes     |
| `target_start_date`       | `start_date`                       | `use_directly`                | Yes     | Yes     |
| `created_by_id`           | `created_by`                       | `use_directly`                | Yes     | No      |
| `item_url_field`          | `permalink_url`                    | `use_directly`                | Yes     | No      |
| `priority`                | --                                 | `use_fixed_value` (P2)        | Yes     | No      |
| `reported_by_ids`         | `followers`                        | `use_directly`                | Yes     | No      |
| `tags`                    | `tags`                             | `use_directly`                | Yes     | Yes     |
| `actual_close_date`       | `completed_at`                     | `use_directly`                | Yes     | No      |
| `applies_to_part_id`      | --                                 | `use_devrev_record` (product) | Yes     | No      |
| `completed`               | `completed`                        | (metadata only, bool)         | Yes     | No      |
| `completed_by`            | `completed_by`                     | (metadata only, user ref)     | Yes     | No      |
| `reported_by`             | `created_by`                       | (metadata only, user ref)     | Yes     | No      |
| `actual_effort`           | `actual_time_minutes`              | (metadata only, float)        | Yes     | No      |
| `resource_subtype`        | `resource_subtype`                 | (metadata only, enum)         | Yes     | No      |
| `parent_task`             | `parent`                           | (metadata only, task ref)     | Yes     | No      |
| Custom: `ext_object_type` | --                                 | `use_raw_jq` ("Subtask")      | Yes     | No      |
| Custom fields             | `custom_fields`                    | Dynamic mapping by GID        | Yes     | Yes     |

> **Note:** Subtask create uses `POST /tasks/{parentGid}/subtasks`, update uses `PUT /tasks/{subtaskGid}`. Parent is resolved via mapper service. Tags are applied individually after creation.

### 2.2.4 User Field Mapping (users -> devu)

| DevRev Field   | Asana Field | Transformation | Forward | Reverse |
| :------------- | :---------- | :------------- | :------ | :------ |
| `display_name` | `name`      | `use_directly` | Yes     | No      |
| `email`        | `email`     | `use_directly` | Yes     | No      |
| `full_name`    | `name`      | `use_directly` | Yes     | No      |

Users are read-only (no reverse sync).

### 2.2.5 Tag Field Mapping (tags -> tag)

| DevRev Field  | Asana Field | Transformation | Forward | Reverse |
| :------------ | :---------- | :------------- | :------ | :------ |
| `name`        | `name`      | `use_directly` | Yes     | No      |
| `color`       | `color`     | (metadata only)| Yes     | No      |
| `description` | `notes`     | (metadata only)| Yes     | No      |

Tags are forward-only. Only `name` is mapped in `initial_domain_mapping.json`; `color` and `description` are extracted into metadata.

### 2.2.6 Comment Field Mapping (comments -> comment)

| DevRev Field       | Asana Field            | Transformation  | Forward | Reverse |
| :----------------- | :--------------------- | :-------------- | :------ | :------ |
| `body`             | `html_text` / `text`   | `use_rich_text` | Yes     | Yes     |
| `parent_object_id` | `parent_id` (task GID) | `use_directly`  | Yes     | Yes     |
| `created_by_id`    | `created_by`           | `use_directly`  | Yes     | No      |
| `modified_by_id`   | `created_by`           | `use_directly`  | Yes     | No      |

> **Note:** Comment create uses `POST /tasks/{taskGid}/stories`. Updates return an error because Asana API does not support updating or deleting comments (stories).

### 2.2.7 Link Field Mapping (links -> link)

| DevRev Field | Asana Field                 | Transformation                                 | Forward | Reverse |
| :----------- | :-------------------------- | :--------------------------------------------- | :------ | :------ |
| `link_type`  | `link_type`                 | `map_enum` (`is_parent_of`, `is_dependent_on`) | Yes     | Yes     |
| `source_id`  | `source` (task/subtask GID) | `use_directly`                                 | Yes     | Yes     |
| `target_id`  | `target` (task/subtask GID) | `use_directly`                                 | Yes     | Yes     |

> **Note:** `is_dependent_on` links use `POST /tasks/{taskGid}/addDependencies`, `is_parent_of` links use `POST /tasks/{taskGid}/setParent`. Other DevRev link types (`is_duplicate_of`, `is_related_to`) are skipped with a warning as Asana has no equivalent.

### 2.2.8 Group Field Mapping (teams -> group)

| DevRev Field  | Asana Field   | Transformation  | Forward | Reverse |
| :------------ | :------------ | :-------------- | :------ | :------ |
| `name`        | `name`        | `use_directly`  | Yes     | No      |
| `description` | `description` | `use_rich_text` | Yes     | No      |
| `member_type` | --            | `use_fixed_value` (`dev_user`) | Yes | No |

Groups (teams) are forward-only (no reverse sync).

### 2.2.9 Group Membership Field Mapping (team_memberships -> object_member)

| DevRev Field         | Asana Field        | Transformation   | Forward | Reverse |
| :------------------- | :----------------- | :--------------- | :------ | :------ |
| `object_id`          | `group_id`         | `use_directly`   | Yes     | No      |
| `add_member_ids`     | `member_ids`       | `use_directly`   | Yes     | No      |
| `target_object_type` | --                 | `use_fixed_value` (`group`) | Yes | No |

Group memberships are forward-only.

Ordinary incremental runs list all applicable workspace users, tags, groups, and group memberships. Before upload, the connector compares each normalized record's ID and content with its last emission. Generated timestamps and member ordering do not affect the comparison. State stores at most 1,024 hashed checkpoints per record type. Uncached records still upload, while a cached record refreshes on the next sync after the sync unit's staggered 20–24 hour interval. Initial syncs and explicit backfills upload every selected record. The SDK uploads rows before persisting fingerprints and cursors together. Checkpoints confirm extraction output only, so a failed load can persist until a refresh succeeds. Team membership records retain the add-only mapping and do not revoke members removed in Asana.

When a group is uploaded, its membership record and any project policy that references it are eligible to upload again. The loader can recreate a missing destination group, so those dependent records must be able to resolve to the new destination ID.

### 2.2.10 Access Rule Field Mapping (project_memberships -> unified_authorization_policy)

| DevRev Field       | Asana Field        | Transformation       | Forward | Reverse |
| :----------------- | :----------------- | :------------------- | :------ | :------ |
| `users`            | `permission_users` | `use_directly`       | Yes     | No      |
| `groups`           | `permission_groups`| `use_directly`       | Yes     | No      |
| `object_access`    | `object_access`    | `make_object_access` | Yes     | No      |

Access rules are derived from Asana project memberships. Each distinct access level (`admin`, `editor`, `commenter`, `viewer`) produces a separate access rule record. Commenters get read access to tasks and subtasks, and comments inherit their parent's access. For `public_to_workspace` projects, workspace users and teams are added as viewers.

Access rules have their own extraction step after tasks, scope check, and completion state. A timeout or rate limit saves the next cursor and stores completed pages in a private SDK artifact. The next invocation resumes at the saved cursor. An expired cursor or changed privacy setting restarts the whole scan so stale pages cannot enter the replacement. Missing visibility or malformed pages fail extraction before a replacement snapshot can be emitted.

Incremental runs still read project visibility and all applicable membership pages. The connector sorts and deduplicates principals and fingerprints the complete normalized policy set without generated timestamps. Before suppressing an unchanged policy, it requires the exact emitting run to have completed with the expected number of applied authorization policies and no reported errors. An absent or unreadable report, including on installations without the optional history permission, keeps replay enabled on the next eligible run. Confirmed snapshots refresh after a staggered 20–24 hour interval to cover unreported drift. Initial syncs and explicit backfills emit every nonempty snapshot. The checkpoint also bounds hashed group dependencies to 1,024 entries. Policies with more referenced groups remain eligible to replay. If the source set is empty, the connector clears its checkpoint and emits no policy artifact. Existing grants can remain because the loader does not support an empty unified policy replacement.

## 2.3 Endpoints

### 2.3.1 Extraction Endpoints (Asana -> DevRev)

Base URL: `https://app.asana.com/api/1.0`

| Object         | Method | Endpoint                                  | Purpose                                              |
| :------------- | :----- | :---------------------------------------- | :--------------------------------------------------- |
| Projects (ESU) | GET    | `/workspaces/{workspaceId}/projects`      | List projects for sync unit selection                |
| Task Count     | GET    | `/projects/{projectId}/task_counts`       | Get task count for progress reporting                |
| Tasks          | GET    | `/projects/{projectId}/tasks`             | List tasks with all fields (opt_fields)              |
| Subtasks       | GET    | `/tasks/{taskGid}/subtasks`               | List subtasks for a task (recursive, up to 2 levels) |
| Users          | GET    | `/users?workspace={workspaceId}`          | List users in workspace                              |
| Tags           | GET    | `/workspaces/{workspaceId}/tags`          | List tags in workspace                               |
| Custom Fields  | GET    | `/projects/{projectId}/custom_field_settings` | List custom field settings for the project           |
| Comments       | GET    | `/tasks/{taskGid}/stories`                | List stories/comments for a task                     |
| Sections       | GET    | `/projects/{projectId}/sections`          | List sections for stage mapping                      |
| Teams          | GET    | `/workspaces/{workspaceId}/teams`         | List teams for group extraction                                     |
| Team Members   | GET    | `/teams/{teamGid}/team_memberships`       | List team members for group membership                              |
| Project Memberships | GET | `/memberships?parent={projectId}`       | List project memberships for access rules                           |
| Project        | GET    | `/projects/{projectId}`                   | Get project privacy setting for access rules                        |
| Workspace Membership | GET | `/users/me/workspace_memberships`    | Check if authorizing user is workspace admin         |
| Attachment     | GET    | `/attachments/{attachmentGid}`            | Get a fresh `download_url` right before streaming    |

All extraction endpoints use offset-based pagination with `limit=100` and `opt_fields` to request specific fields.

For time-scoped and incremental syncs, tasks are filtered using the `modified_since` API parameter (lower bound from `extract_from`) and client-side filtering (upper bound from `extract_to`). Subtasks, comments, and attachments are filtered client-side on both bounds.

### 2.3.2 Loading Endpoints (DevRev -> Asana)

| Object                 | Method | Endpoint                              | Purpose                        | Status              |
| :--------------------- | :----- | :------------------------------------ | :----------------------------- | :------------------ |
| Task (create)          | POST   | `/tasks`                              | Create a new task              | Implemented |
| Task (update)          | PUT    | `/tasks/{taskGid}`                    | Update an existing task        | Implemented |
| Attachment             | POST   | `/attachments`                        | Create external URL attachment | Implemented |
| Subtask (create)       | POST   | `/tasks/{parentGid}/subtasks`         | Create subtask for a task      | Implemented |
| Comment (create)       | POST   | `/tasks/{taskGid}/stories`            | Create comment on a task       | Implemented |
| Dependency (add)       | POST   | `/tasks/{taskGid}/addDependencies`    | Add dependency link            | Implemented |
| Dependency (remove)    | POST   | `/tasks/{taskGid}/removeDependencies` | Remove dependency link         | Implemented |
| Parent (set)           | POST   | `/tasks/{taskGid}/setParent`          | Set parent for subtask         | Implemented |
| Section (add task)     | POST   | `/sections/{sectionGid}/addTask`      | Move task to section/stage     | Implemented |
| Tag (add to task)      | POST   | `/tasks/{taskGid}/addTag`             | Add tag to task                | Implemented |
| Tag (remove from task) | POST   | `/tasks/{taskGid}/removeTag`          | Remove tag from task           | Implemented |

> **Note:** All loading endpoints are implemented in `load-data.ts` and `load-attachments.ts`.

## 2.4 Source System Analysis and Constraints

### 2.4.1 Rate Limiting

| Limit               | Value                 | Description                                     |
| :------------------ | :-------------------- | :---------------------------------------------- |
| Requests per minute | 1,500                 | Applies to all API tiers (Standard and Premium) |
| Response code       | 429 Too Many Requests | Returned when rate limit is exceeded            |
| Retry strategy      | `Retry-After` header  | Emit `*_DELAYED` with the `Retry-After` value   |

The `AsanaClient` uses `axios-retry` (3 attempts, exponential backoff 2s, 4s, 8s) for network errors and 5xx responses only. 429s are never retried in-process: sleeping on `Retry-After` inside the worker could run it into the Lambda hard timeout.

`handleExtractionError` supplies a delay value and `handleLoadingError` returns `{ status: 'delay', delaySeconds }` for a 429 (Asana's `Retry-After`, or 60s if missing). Workers return a delay result so `@devrev/airsync-sdk` emits the phase delay event and the platform reschedules. This covers metadata, data and attachment extraction, and data/attachment loading. External-sync-unit extraction has no `*_DELAYED` event, so a 429 there fails the phase with a "retry in N seconds" message.

### 2.4.2 Pagination

| Type      | Description                                                               |
| :-------- | :------------------------------------------------------------------------ |
| Style     | Offset-based                                                              |
| Page size | 100 items per page (tasks, users, tags, custom fields, stories, sections) |
| Mechanism | Response includes `next_page.offset`; pass as `offset` query parameter    |
| Expiry    | Offset tokens expire. A saved offset that Asana rejects with 400 `pagination token has expired` resets that listing (tasks, users, tags, groups) to the first page instead of failing the phase. Already-pushed items are re-pushed; records are keyed by ID. |

### 2.4.3 Response Format

| Property    | Value            |
| :---------- | :--------------- |
| Format      | application/json |
| Charset     | UTF-8            |
| API Version | Asana API v1.0   |

### 2.4.4 Response Codes

| Code | Description           | Handling                                     |
| :--- | :-------------------- | :------------------------------------------- |
| 200  | Success               | Process response                             |
| 201  | Created               | Process response (loading)                   |
| 400  | Bad Request           | Log and report error                         |
| 401  | Unauthorized          | Token expired or invalid; re-authenticate    |
| 403  | Forbidden             | Insufficient permissions; log and skip       |
| 404  | Not Found             | Object deleted or inaccessible; log and skip |
| 429  | Too Many Requests     | Emit `*_DELAYED` (ESU phase: fail)           |
| 500  | Internal Server Error | Retry with exponential backoff               |

## 2.5 Metadata Extraction

During the metadata extraction phase, the connector:

1. Fetches **custom fields** for the project via `/projects/{projectId}/custom_field_settings`. Each custom field is mapped to a DevRev field definition based on its type:
   - `text` -> text
   - `number` -> float
   - `enum` -> enum (with allowed values from `enum_options`)
   - `multi_enum` -> enum with collection (with allowed values)
   - `date` -> timestamp
   - `people` -> reference (user reference with collection)
   - `formula` -> text (read-only; computed `display_value` is extracted)
   
   Custom field definitions are added to both the **task** and **subtask** record type schemas.

2. Fetches **sections** for the project via `/projects/{projectId}/sections`. Sections are mapped to DevRev stage diagrams:
   - First section -> `open` state
   - Middle sections -> `in_progress` state
   - Last section -> `closed` state
   - All transitions between stages are allowed (`all_transitions_allowed: true`)

3. For subtasks, a simplified stage diagram is generated:
   - `open` (not completed) — maps to state `open`
   - `completed` (completed) — maps to state `closed` (with `is_end_state: true`)

`getEnrichmentFailure` returns a `TaskResult` to the worker: delay with the `Retry-After` value (60s fallback) for 429, error with an error record for other failures, or null so enrichment continues. The worker returns that result. The SDK sends metadata progress on soft timeout. The phase keeps no state, so `CONTINUE_EXTRACTING_METADATA` rebuilds the metadata from scratch.

## 2.6 Data Extraction Architecture

Data extraction (`data-extraction.ts`) uses a **buffer-and-flush** pattern to ensure timeout safety:

1. For each task page, the worker iterates through tasks one at a time.
2. Each task's sub-objects (subtasks, comments, attachments, links) are collected into a `TaskExtractionBuffer` object.
3. Only after the entire task tree (including recursive subtasks) is fully processed, the buffer is flushed atomically to repos.
4. Timeout is checked after each task flush — if the worker times out mid-task, no partial data is pushed, preventing duplicates on resume.
5. On resume (`CONTINUE_EXTRACTING_DATA`), extraction starts from `lastExtractedTaskIndex + 1` on the current page.

**Comment filtering:** During extraction, comments are filtered to exclude:
- Attachment-only comments (comments containing only an asset URL with no text content)
- Comments with mixed content where stripping asset URLs leaves no remaining text
- Image-only comments are kept (they reference inline images)

**Time-scoped extraction:** The platform provides `extract_from` and `extract_to` on `adapter.event.payload.event_context`. Tasks use `extract_from` as the Asana API's `modified_since` parameter (lower bound); `extract_to` is applied client-side (upper bound) since Asana has no `modified_before` parameter. Subtasks are filtered by `created_at` and `modified_at` against both bounds. Comments and attachments are filtered by `created_at` against both bounds. The `prepareStateForExtraction` function resets entity progress on incremental syncs; time bounds are read directly from the event (not stored in state).

For bounded extraction, Asana updates a task's `modified_at` when a story is created. The connector skips story requests for tasks whose own valid `modified_at` is before `extract_from`, unless a downloadable in-window attachment needs comment ownership resolved. It still visits subtasks independently so changes to a descendant are discovered through unchanged ancestors.

## 2.7 Attachments Handling

Attachments are extracted from task properties during data extraction. Each task includes an `attachments` array with `download_url` and `name` (requested via opt_fields). The normalized attachment contains: `id` (GID), `url` (download_url), `file_name` (name), `parent_id`, and `inline` flag.

The connector collects file descriptors according to the owning record type's `extract_attachments` flag. An explicit false skips files independently of record extraction. An absent parent flag uses the SDK's legacy attachment selection. The SDK uses the `attachments` repository to pass descriptors to the streaming worker.

**Inline attachments:** The connector identifies inline images by scanning `html_notes` (task descriptions) and `html_text` (comments) for `<img>` tags with `data-asana-type="attachment"`. These are marked with `inline: true`. Comment-attached images are mapped to their parent comment GID rather than the task GID.

**Forward (extraction):** The `download_url` stored during data extraction is not used for downloading, because it expires within minutes and the attachments phase can run much later. Before each download, the `stream` function calls `GET /attachments/{gid}` (`getAttachment`) for a fresh URL. Batch size is 10 attachments per batch: at 50, parallel DNS lookups and sockets exhausted the Lambda (`EMFILE`, `getaddrinfo EBUSY`). During time-scoped or incremental sync, attachments are filtered by `created_at` against both `extract_from` (lower bound) and `extract_to` (upper bound).

**Reverse (loading):** Attachments are downloaded from DevRev artifact URLs and uploaded to Asana as file attachments via `POST /attachments` (multipart form upload) using `createTaskAttachment`. The parent task is resolved via the mapper service.

## 2.8 Rich Text Handling

Asana provides task descriptions and comments as HTML (`html_notes`, `html_text`). The connector parses this HTML into DevRev's AirSync rich text format:

- Inline attachment `<img>` tags (`data-asana-type="attachment"`) are stripped before processing to prevent duplication with extracted attachments
- `<br>` tags are converted to newlines, `</p>` tags to double newlines, and remaining HTML tags are stripped
- HTML entities are decoded (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&#39;`, `&nbsp;`)
- Asana mentions (`<a data-asana-gid="..." data-asana-type="user">@name</a>`) are converted to AirSync mention objects with external user references

**Reverse (loading):** Rich text from DevRev is converted to Asana HTML via `serializeToAsanaHtml` in `rich-text-serializer.ts`. Text is HTML-escaped and newlines are converted to `<br>` tags. Mentions are rendered as `<a data-asana-gid="..." data-asana-type="user">` tags. The output is wrapped in a `<body>` element. Plain text extraction is also available via `serializeToPlainText`.

## 2.9 Coverage Reporting

Jest generates `code/coverage/lcov.info` during `npm test` and enforces the configured 80% global coverage thresholds. It uses the V8 coverage provider so `ts-jest` source maps resolve to valid source paths in the LCOV report. After lint, tests, and build pass, `.github/workflows/ci.yml` uploads this report to Coveralls for pull requests and pushes to `main`. The upload uses the workflow's `GITHUB_TOKEN` and `code` as its source base path so LCOV entries resolve to repository files.

The workspace regression tests exercise the mapping entry points, name lookup, and worker guards in the Jest process. The HTTP integration suite launches a separate SDK worker thread to verify the resulting task requests, control events, and persisted state.

Enable `devrev/airsync-asana-snap-in` in the Coveralls GitHub integration for coverage reports and pull request checks to appear. The README links to its Coveralls page and displays the coverage badge for `main`. No additional repository secret is required.

# 3. Limitations

1. **Comment updates:** Asana API does not support updating or deleting comments (stories). Reverse sync for comments is create-only; update requests are silently treated as no-ops (return success without action).
2. **Subtask depth:** Subtask extraction is limited to 2 levels of nesting (subtask and sub-subtask, i.e. `MAX_SUBTASK_DEPTH = 2` where 0 = project task, 1 = subtask, 2 = sub-subtask). This is a DevRev platform limitation: links only support 2 levels deep.
3. **Multi-homing:** Asana tasks can belong to multiple projects. The connector syncs tasks from the selected project only; section/stage is derived from the membership in the current project context.
4. **Guest access:** Guests in Asana have zero visibility by default. The connector only syncs objects accessible to the authenticated user.
5. **Custom field types:** The `formula` custom field type is mapped as `text` and its computed `display_value` is extracted. Full formula semantics are not preserved.
6. **Priority mapping:** Asana does not have a native priority field. All tasks are assigned a fixed priority of P2 in DevRev.
7. **User creation:** Users are forward-only (Asana -> DevRev). New DevRev users cannot be created in Asana.
8. **Tag record creation:** Tag records are forward-only (Asana -> DevRev). New tags cannot be created in Asana from DevRev. However, tag assignments to tasks are bidirectional.
9. **Project not synced as record:** Asana Projects are used as external sync unit selectors but are not synced as DevRev Enhancement/Part records. Project metadata (name, description, owner, dates) is not imported.
10. **Project visibility is user-scoped:** The connector can only see and sync projects that the authorizing user has access to. If a non-admin user authorizes the connection, private projects they are not a member of will not appear in the sync unit list. A runtime warning is logged when this is detected during ESU extraction.
11. **Groups/Teams are forward-only:** Teams are extracted as groups with their memberships. Reverse sync (creating teams in Asana from DevRev) is not supported.
12. **Access rules are forward-only:** Project membership permissions are extracted as access rules per access level. Reverse sync (setting permissions in Asana from DevRev) is not supported.


# 4. Loading Implementation

Loading (DevRev -> Asana) is implemented for tasks, subtasks, comments, links, and attachments.

### Record Types

| Record Type | Create | Update | Notes                                                                                                         |
| :---------- | :----- | :----- | :------------------------------------------------------------------------------------------------------------ |
| Task        | Yes    | Yes    | Fields: name, assignee, html_notes, due_on, start_on, completed. Section and tags applied after create/update. |
| Subtask     | Yes    | Yes    | Same fields as task. Created via `POST /tasks/{parentGid}/subtasks`. Parent resolved via mapper service.       |
| Comment     | Yes    | Yes    | Create via `POST /tasks/{taskGid}/stories`; update via `PUT /stories/{storyGid}`.                       |
| Link        | Yes    | Yes    | `is_dependent_on` via `addDependencies`, `is_parent_of` via `setParent`. `is_duplicate_of`/`is_related_to` skipped. |
| Attachment  | Yes    | N/A    | Downloaded from DevRev artifact URL and uploaded as file attachment via multipart form.                        |

### Files Involved in Loading

| File                                                     | Purpose                                                              |
| :------------------------------------------------------- | :------------------------------------------------------------------- |
| `code/src/asana/data-denormalization.ts`                 | `denormalizeTask`, `denormalizeComment`, `denormalizeLink` — converts DevRev data to Asana API format |
| `code/src/utils/rich-text-helpers.ts`                    | `serializeToAsanaHtml`, `serializeToPlainText` — rich text to Asana HTML |
| `code/src/utils/loading-helpers.ts`                      | `handleLoadingError` (429 → delay), `resolveExternalId` (DevRev ID → Asana GID via mappers), `resolveRef` (reference object → Asana GID), `extractExternalIdFromRef` (extract external ID from SDK reference objects) |
| `code/src/utils/field-extraction-helpers.ts`             | `toTimestamp`, `toDateOnly`, `extractCustomFields`, `extractSectionFromMemberships` — pure data transformation utilities |
| `code/src/utils/permissions-helpers.ts`                  | `extractPermissions` — reads project grants, validates the complete listing, and emits or defers the access rule snapshot. |
| `code/src/utils/incremental-records.ts`                  | Filters unchanged workspace records and bounds persisted upload checkpoints. |
| `code/src/functions/loading/index.ts`                    | Loading orchestrator — defines `LoaderState`, calls `spawn()`        |
| `code/src/functions/loading/default-reverse-project.ts`   | Workspace project selection, paginated exact-name lookup, and persisted project GID |
| `code/src/functions/loading/workers/load-data.ts`        | Task, subtask, comment, and link create/update via `adapter.loadItemTypes()` |
| `code/src/functions/loading/workers/load-attachments.ts` | Attachment download and upload via `adapter.loadAttachments()`       |
| `code/src/asana/api-client/index.ts`                     | Write methods: `createTask`, `updateTask`, `createTaskSubtask`, `createTaskComment`, `addTaskDependencies`, `setTaskParent`, `addTaskToSection`, `addTagToTask`, `removeTagFromTask`, `createTaskAttachment` |

### Partial Failure Handling

Section assignment and tag application are performed after the primary task/subtask create/update. If these secondary operations fail, the task is still reported as successfully created/updated, but a warning is logged with the task GID and DevRev ID for traceability. This prevents a tag assignment failure from blocking the entire task creation.

### Comment Updates

The `updateComment` handler resolves the story GID and updates its text through `PUT /stories/{storyGid}`. It returns `{ status: 'success', id, modifiedDate }` on success or a delay/error result on failure.

## SDK worker contract

The connector requires Node.js 20+ and `@devrev/airsync-sdk`. Extraction workers register with `processExtractionTask`; loading workers use `processLoadingTask`. All return a `TaskResult`; attachment streaming and loader callbacks return status unions with `delaySeconds` or error records. Attachment extraction and both loading workers return SDK streaming/loading calls directly, preserving progress, delays and failures without redundant start/completion logs. The SDK owns response emission, timeout defaults, and separate SDK state. Existing ESU repo configuration is retained.

Mapper lookups return an unwrapped response or null. `resolveExternalId` logs and returns null when missing or failed; extraction keeps unmapped attachments and keeps files on lookup failures. The sync window remains `extract_from`/`extract_to`.

`npm run test:server` sets `AIRSYNC_LOCAL_DEVELOPMENT=1` for the local test server. Its direct `@devrev/typescript-sdk` development dependency provides snap-in runner types.

Upgrade between runs after v1 workers finish. Once v2 persists state, rollback requires a verified saved v1 state with the v1 connector, or explicit reset/reinitialization and reimport; draining alone does not restore v1 compatibility.

### Migration integration verification

`code/src/sdk-migration.integration.test.ts` exercises the installed SDK and connector workers in real worker threads, with both platform and Asana HTTP endpoints served locally. It covers transient 5xx retries and request parameters; metadata failure short-circuiting; metadata timeout defaults; 429 delay seconds and the 60-second fallback; ESU retry hints; flat v1 state conversion; data timeout and continuation from the persisted next-page offset; mapper records, 404/null and HTTP failures; and real loader create/update/429/error outcomes. Each worker invocation must produce exactly one platform callback. These tests require no live credentials and run with the standard Jest suite.

`code/src/utils/policy-replay.test.ts` runs in the Jest process so coverage includes exact-run confirmation and the replay decisions for incomplete, failed, or unavailable loader reports.

### Marketplace release workflows

Label a pull request `marketplace-submission` before merging it into `main` to create a DEV submission. A user with repository write access can comment `/promote dev`, `/promote qa`, or `/promote prod` on a PR merged into `main`. The shared workflow packages the PR's merge commit and links the submission in the PR and job summary. Review and publication continue in the DevRev developer console.

Configure these GitHub Actions secrets before running the workflows.

- `DEVREV_DEV_PAT`, `DEVREV_QA_PAT`, and `DEVREV_PROD_PAT` hold the publisher credentials for their respective environments.
- `READ_GITHUB_ACTIONS_RELEASES` grants read access to the release assets in `devrev/github-actions`. The workflow verifies the downloaded binary against the pinned SHA-256 digest.
- `MARKETPLACE_CONFIG` holds the contents of the deployer's `marketplace.yaml`. Its `dev`, `qa`, and `prod` entries specify the existing Asana listing slug, snap-in package slug, and `asana-oauth-secret` developer connection for each environment. GitHub writes the file to the runner for the submission step.
