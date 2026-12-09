# WaSphere Architecture

## 1. System Overview & Stack Rules

WaSphere 1.3.0 is a pnpm workspace with three independently built TypeScript applications.

| Service | Runtime | Responsibility |
| --- | --- | --- |
| Dashboard UI | Next.js 16.2.6 App Router, React 19.2.4, Tailwind CSS 4 | Server-rendered pages, interactive dashboard, same-origin browser API handlers |
| Dashboard API | NestJS 10 on Express, Prisma 6, PostgreSQL | Identity, workspaces, API keys, contacts, inbox, audit, streaming and proxying |
| WA Server | NestJS 10 on Express, Baileys 7.2.0 and optional Meta Cloud API | WhatsApp sessions, provider operations, inbound events and outbound messages |

`docker-compose.yml` builds these applications and runs PostgreSQL 16. Host-port defaults are 3004 (UI), 3000 (Dashboard API) and 3001 (WA Server). UI server-side requests use `DASHBOARD_API_URL`. Dashboard API uses `DATABASE_URL` and the registered WA Server URL. WA Server routes use the `/api` prefix. Dashboard API business routes use their controller paths directly.

Use the root `pnpm-lock.yaml` for workspace and container builds. The containers use Node 20, and Next.js builds with `output: "standalone"`. Dashboard API owns the Prisma schema and migrations. WA Server stores session files under `./sessions` and keeps active sockets, retry state, caches and bulk job outcomes in process memory.

## 2. Directory Tree & File Responsibilities

<pre>
.
|-- ARCHITECTURE.md
|-- CONFIGURATION.md
|-- docker-compose{,.prod,.dev,.demo}.yml
|-- package.json
|-- pnpm-workspace.yaml
|-- pnpm-lock.yaml
`-- packages/
    |-- dashboard-api/
    |   |-- Dockerfile
    |   |-- entrypoint.sh
    |   |-- prisma/
    |   |   |-- schema.prisma
    |   |   `-- migrations/
    |   |-- src/
    |   |   |-- main.ts
    |   |   |-- app.module.ts
    |   |   |-- auth/             workspaces/       prisma/
    |   |   |-- api-keys/         team/             mail/
    |   |   `-- contacts/         inbox/            internal/
    |   |       webhooks/         media/            health/
    |   `-- test/
    |-- wa-server/
    |   |-- Dockerfile
    |   |-- src/
    |   |   |-- main.ts
    |   |   |-- app.module.ts
    |   |   |-- auth/             allowlist/        rate-limit/
    |   |   |-- sessions/         messages/         groups/
    |   |   |-- contacts/         webhooks/         audit/
    |   |   `-- whatsapp/
    |   |       |-- baileys.adapter.ts
    |   |       `-- providers/
    |   `-- test/
    `-- dashboard-ui/
        |-- AGENTS.md
        |-- next.config.ts
        |-- middleware.ts
        |-- app/
        |   |-- layout.tsx
        |   |-- globals.css
        |   |-- dashboard/
        |   |-- docs/
        |   `-- api/
        |-- components/
        |-- lib/
        `-- public/
</pre>

| Path | Boundary |
| --- | --- |
| `dashboard-api/src/main.ts`, `app.module.ts` | HTTP bootstrap, body parsing, validation, CORS, OpenAPI and module composition. |
| `dashboard-api/src/prisma/prisma.service.ts`, `prisma/schema.prisma`, `prisma/migrations/` | Shared Prisma Client, relational model and versioned DDL. The API entrypoint generates the client and deploys migrations before starting Node. |
| `dashboard-api/src/auth/`, `team/`, `api-keys/`, `workspaces/` | Authentication, workspace membership, permissions, configuration, audit views and WA proxy. `workspaces/proxy.service.ts` forwards authorized requests using the registered server token. |
| `dashboard-api/src/inbox/`, `contacts/`, `internal/`, `webhooks/`, `media/` | Inbox ingestion, conversation and contact records, SSE, internal callbacks, webhook delivery and stored media reads. |
| `wa-server/src/sessions/`, `messages/`, `groups/`, `contacts/` | Session lifecycle, message DTOs/operations, group actions and WhatsApp directory/profile operations. |
| `wa-server/src/whatsapp/baileys.adapter.ts`, `providers/` | Socket lifecycle and multi-file auth. `ProviderRegistry` selects Baileys or enabled Meta for shared operations. Baileys-only features use the adapter. |
| `wa-server/src/webhooks/`, `audit/` | Event serialization/callbacks and request audit events. |
| `dashboard-ui/app/dashboard/`, `components/` | Route pages and feature UI. `components/inbox/use-thread-messages.ts` owns thread fetches, older pages and receipt updates. |
| `dashboard-ui/app/api/`, `lib/server-fetch.ts`, `lib/use-inbox-stream.ts` | Browser-facing routes, server-side HTTP/first-workspace resolution and the client SSE subscription. |
| `dashboard-ui/app/layout.tsx`, `app/globals.css`, `components/ui/`, `public/` | Root shell, theme tokens, reusable UI primitives and static assets. |

Paths in the responsibility table are relative to `packages/` unless shown in the root tree.

## 3. Dependency & Wiring Map

- Browser pages render through Next.js. Server Components can fetch Dashboard API data directly. Interactive components use the same-origin `app/api/` handlers, which read `wa_access` and usually resolve the first workspace from `GET /workspaces`. `lib/server-fetch.ts` uses Node HTTP/HTTPS for JSON. The Inbox SSE handler streams the upstream body separately.
- Dashboard API controllers validate DTOs through NestJS. Authorization uses JWT or workspace API keys where `CombinedAuthGuard` is applied. The proxy checks API-key permissions and an optional session scope, gets the workspace's credentials and injects `X-Api-Token` for WA Server. Inbox send and start-conversation services also call WA Server directly.
- WA Server posts audit and workspace callback events to `POST /internal/audit` and `POST /internal/webhook-event/:workspaceId` on Dashboard API with `X-Internal-Secret`. Callback events feed `InboxIngestService` and signed webhook fan-out. Inbox ingestion publishes local events consumed by the workspace SSE stream. Meta events enter WA Server at `GET/POST /api/meta/webhook/:sessionId`.
- The WA proxy has independent `WA_PROXY_CONNECT_TIMEOUT_MS` (10000), `WA_PROXY_RESPONSE_TIMEOUT_MS` (60000) and `WA_PROXY_READ_TIMEOUT_MS` (30000) limits. `DASHBOARD_SEND_TIMEOUT_MS` is the Next.js JSON client's idle limit for sends (105000). Body timeout after response headers closes the partial response.
- Baileys uses a macOS browser preset, bounded protocol-version lookup with bundled fallback, and terminal `failed` status when WA rejects pairing (405) or replaces the linked connection (440). The adapter requires a WhatsApp IQ ping acknowledgement before publishing `connected`. It repeats the probe 20 seconds after each successful check with an 8-second reply timeout. A failed check closes the current socket and follows the existing bounded reconnect flow. Session status is `disconnected` during backoff, `connecting` on a new attempt, and `failed` when retries are exhausted.
- `GET /api/sessions` and `GET /api/sessions/:id` expose Baileys `status`, `retryCount`, `lastError`, `lastDisconnectReason` and `lastDisconnectCode` as available, plus ISO timestamps `lastDisconnectAt` and `lastSocketAckAt` once observed. The last disconnect reason, code and time remain visible after recovery. The active error and retry count reset when the new socket is verified.
- Baileys messaging operations return HTTP 503 with `SESSION_NOT_CONNECTED` when their socket is unavailable. If a request times out and a fresh probe confirms the socket is responding, HTTP 503 carries `WA_REQUEST_TIMEOUT`. The Dashboard API proxy forwards the WA Server response status and body. In-flight failures with ambiguous acceptance carry `deliveryUncertain` and do not trigger provider fallback.

### Browser routes to backend routes

`W` means `/workspaces/:workspaceId` on Dashboard API. `P` means `W/proxy/api`, forwarded to the matching `/api` route on WA Server. Request fields below use the wire names. DTOs are authoritative for validation and optional fields.

| Browser route and method | Upstream and input |
| --- | --- |
| `GET /api/auth/register-available`, `POST /api/auth/register`, `POST /api/auth/login` | Same suffix under `/auth`; register/login send email and password. |
| `POST /api/auth/refresh`, `POST /api/auth/logout`, `GET /api/auth/me` | Refresh sends the `wa_refresh` cookie value as `refreshToken` to `/auth/refresh`. Logout clears UI cookies and makes a best-effort upstream logout call. Me derives UI claims from `wa_access`. |
| `POST /api/auth/forgot-password`, `POST /api/auth/reset-password`, `POST /api/auth/accept-invite`, `GET /api/invites/:token` | Corresponding backend paths without the browser `/api` prefix. Payloads are `{email}`, `{token,newPassword}`, `{token,email,password}`, or URL token. |
| `GET /api/settings/workspace`, `PATCH /api/settings/workspace`, `POST /api/settings/test-connection` | `GET W`; patch `W/wa-server` with `{waServerUrl,waServerToken}` or `W/branding` with `{name,logo}`; test probes WA health with `{url,token?}`. |
| `GET /api/stats`, `GET /api/developer/audit-logs`, `GET /api/developer/token` | `W/stats`, `W/audit-logs` (page, pageSize, from, to, sessionId, statusCode), `W` for configuration status. |
| `GET/POST /api/sessions`, `GET/DELETE /api/sessions/:id` | `P/sessions` and `P/sessions/:id`; create sends `id`, optional proxy/config, provider and Meta credentials per `CreateSessionDto`. |
| `POST /api/sessions/:id/logout`, `PATCH /api/sessions/:id/config`, `GET /api/sessions/:id/capabilities`, `GET/POST /api/sessions/:id/templates` | Same suffix under `P/sessions/:id`; config uses `PatchSessionConfigDto` and template creation uses `CreateTemplateDto`. |
| `POST /api/sessions/meta-test`, `GET /api/meta/webhook-base` | `P/sessions/meta/test-connection` takes `{phoneNumberId,accessToken}`. Webhook base reads `WA_SERVER_PUBLIC_URL` in Next.js. |
| `POST /api/messages/:type`, `POST /api/messages/send` | `P/sessions/:sessionId/messages/:type`; browser sends `sessionId` and the type-specific DTO. Text uses `{to,text}`; document uses `{to,url,fileName,mimetype}`. The send alias routes text/image and maps `imageUrl` to `url`. |
| `POST /api/messages/bulk`, `GET /api/messages/bulk/:jobId?sessionId=…` | `P/sessions/:sessionId/messages/bulk[/:jobId]`; create maps `{recipients,text,delayMs}` to `{recipients,message:{text},delayMs}`. Poll uses the original session ID. |
| `GET/POST /api/inbox/conversations` | `W/conversations`; GET accepts `status,sessionId,q,limit,cursor`. POST sends `{sessionId,to,text}`. |
| `GET/PATCH /api/inbox/conversations/:id` | `W/conversations/:id`; patch accepts `status,tags,notes`. |
| `GET/POST /api/inbox/conversations/:id/messages`, `POST /api/inbox/conversations/:id/read` | Same suffix under `W/conversations/:id`. GET uses `limit,cursor`. POST message uses the discriminated reply fields in `SendReplyDto` and `components/inbox/types.ts`. Read has an empty body. |
| `GET /api/inbox/stream` | `W/inbox/stream`; SSE emits `message.new`, `conversation.update`, `message.status`. |
| `GET/POST /api/contacts`, `PATCH/DELETE /api/contacts/:id`, `GET /api/contacts/tags` | Same suffix under `W/contacts`. GET uses `search,tag,limit,cursor`; create uses `phone,savedName,tags`; patch uses `savedName,tags,notes`. |
| `POST /api/contacts/{bulk,export,import}` | Same suffix under `W/contacts`; bodies are `{ids,action,tag?}`, `{ids?}`, and `{contacts:[{phone,name?,tags?,notes?}]}`. |
| `GET/POST /api/developer/api-keys`, `PATCH/DELETE /api/developer/api-keys/:id`, `POST /api/developer/api-keys/:id/rotate` | `W/api-keys` and corresponding ID subpaths. Create sets `name,permissions,sessionId,expiresAt`; patch also supports `isActive`. |
| `GET/POST /api/webhooks`, `PATCH/DELETE /api/webhooks/:id`, `POST /api/webhooks/:id/test` | Same suffix under `W/webhooks`. Mutations use `name,url,events,isActive`; the create DTO also accepts `retryMax`. |
| `GET /api/team/{my-role,members,roles,invites}`, `POST /api/team/{roles,invites}`, `PATCH/DELETE /api/team/{members,roles}/:id`, `DELETE /api/team/invites/:id` | Corresponding routes under `W` without `/team`. Roles use `name,capabilities`; member patch uses `role`; invites use `role,email?`. |
| `GET /api/version` | Next.js handler reads the installed version and checks GitHub's latest release. |
| `GET /docs/admin/…`, `GET /docs/wa-server/…` | Next.js proxies each service's API reference and associated paths. The default upstream path is `/api/reference`. |

For the browser Inbox, the message list requests `media=reference`. Inline attachment bytes come from the authenticated single-message `GET W/conversations/:id/messages/:messageId/attachment` route, with matching same-origin routing and byte-range support. Requests that omit `media` retain the existing message response. The signed workspace callback still fans out the public `message.receipt` event with a `userReceipt` array, including read, delivery and played timestamps as available.

The root layout imports `globals.css`, `next/font/google` (Outfit), theme providers, tooltips and the toaster. The dashboard layout adds its dashboard shell. Next.js generates the HTML and its bundles. `public/` maps to root-relative static URLs, including `/screenshots/…`. The README preview lives in root `assets/`.

## 4. Database Schema (PostgreSQL)

The repository ships PostgreSQL. This table records the physical SQL names from `schema.prisma` and `prisma/migrations/`. All primary keys are UUID `id` columns. `?` marks a nullable column. Unique constraints are listed alongside secondary indexes. DESC marks descending index keys.

| Table | Columns besides id | Foreign keys | Unique constraints and secondary indexes |
| --- | --- | --- | --- |
| `audit_logs` | timestamp, session_id?, actor_token_prefix?, method, endpoint, status_code?, request_hash?, ip_address? | — | timestamp DESC; (session_id, timestamp DESC) |
| `users` | email, password_hash, created_at, updated_at | — | unique email |
| `workspaces` | name, owner_id, wa_server_url?, wa_server_token?, wa_server_token_iv?, logo?, created_at, updated_at | owner_id → users, cascade | owner_id |
| `workspace_members` | workspace_id, user_id, role, custom_role_id?, created_at | workspace_id → workspaces and user_id → users, cascade; custom_role_id → custom_roles, set null | unique (workspace_id, user_id); user_id; custom_role_id |
| `custom_roles` | workspace_id, name, capabilities, created_at, updated_at | workspace_id → workspaces, cascade | unique (workspace_id, name); workspace_id |
| `workspace_invites` | workspace_id, token_hash, role, custom_role_id?, created_by, expires_at, accepted_at?, created_at | workspace_id → workspaces, cascade; custom_role_id → custom_roles, set null | unique token_hash; workspace_id |
| `refresh_tokens` | user_id, token_hash, expires_at, revoked_at?, created_at | user_id → users, cascade | unique token_hash; user_id; token_hash |
| `password_reset_tokens` | user_id, token_hash, expires_at, used_at?, created_at | user_id → users, cascade | unique token_hash; token_hash |
| `api_keys` | workspace_id, name, key_prefix, key_hash, permissions, session_id?, is_active, created_at, last_used_at?, expires_at?, created_by? | workspace_id → workspaces, cascade; created_by → users, set null | unique key_prefix; workspace_id; key_prefix; (workspace_id, is_active) |
| `webhooks` | workspace_id, name, url, events, signing_secret, is_active, retry_max, failure_count, created_at, last_delivered_at?, last_failed_at? | workspace_id → workspaces, cascade | workspace_id; (workspace_id, is_active) |
| `contacts` | workspace_id, jid, phone, whatsapp_name?, saved_name?, avatar_url?, tags, notes?, created_at, updated_at | workspace_id → workspaces, cascade | unique (workspace_id, jid); (workspace_id, phone); (workspace_id, updated_at DESC, id DESC) |
| `conversations` | workspace_id, contact_id, session_id, status, last_message_at, last_preview?, unread_count, tags, session_deleted_at?, metadata?, created_at, updated_at | workspace_id → workspaces and contact_id → contacts, cascade | unique (workspace_id, session_id, contact_id); (workspace_id, status, last_message_at DESC, id DESC); (workspace_id, session_id, status, last_message_at DESC, id DESC); (workspace_id, last_message_at DESC, id DESC) |
| `messages` | workspace_id, conversation_id, wa_message_id, direction, type, body?, media_url?, payload?, status, from_me, wa_timestamp, created_at | workspace_id → workspaces and conversation_id → conversations, cascade | unique (workspace_id, wa_message_id); (conversation_id, wa_timestamp DESC, id DESC) |

SQL column types include text, UUID, TIMESTAMPTZ, integer, boolean, JSONB and arrays. `contacts.tags` is a text array. Conversation tags, role capabilities, API permissions and webhook events are JSONB. Enum values are `OWNER/ADMIN/MEMBER` (role), `OPEN/RESOLVED/SNOOZED` (conversation), `INBOUND/OUTBOUND` (direction) and `PENDING/SENT/DELIVERED/READ/FAILED` (delivery). Session IDs are provider-side strings. The audit table has no workspace ID, and `workspace_invites.created_by` is stored as a UUID without a declared foreign key.

## 5. UI & Coding Conventions

- Use the existing App Router boundary. Keep token lookup and server HTTP in server files. Add `"use client"` at interactive entry points that need component state, event handlers or browser APIs.
- Use Tailwind semantic utilities from `app/globals.css`: `bg-background`, `text-foreground`, `bg-card`, `text-muted-foreground`, `border-border`, `text-primary` and `text-destructive`. `:root` sets defaults, `.dark` overrides theme values, and `@theme inline` maps semantic tokens. `--radius` drives the radius scale, `--card-dot` the card pattern, and `--font-outfit` the generated font. Shared primitives use `data-slot`, variants and `cn()`.
- Use keyed React rows and component-scoped state. Keep message status updates keyed by WhatsApp message ID. Inbox and Contacts render cursor pages. Thread history loads older pages on demand. Keep search debounced, deduplicate pages and cancel stale reads when filters or the active thread change.
- Keep HTTP contracts in controllers/DTOs and data access in services. Scope conversation and contact access to the workspace before reads or writes. Reuse `PrismaService`, keep related DB writes together and do provider I/O outside transactions. Update `schema.prisma` and add a new migration together.
