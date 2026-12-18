# DDIN TC Daily Tool

This application manages TC assignments, agent registration, GPS-verified field visits, photo evidence and visit reports. It also includes Macye Macye Phone Distribution for partner phone stock intake, accountable transfers and inventory history. PostgreSQL stores the operational data. The browser application is a PWA for TC field work and includes the role-restricted phone distribution portal.

## Services

| Service | Responsibility | Local port |
| --- | --- | ---: |
| API Gateway (`backend/ApiGateway`) | Routes authenticated API traffic | 3000 |
| AuthService (`backend/AuthService`) | Login, token refresh, users, roles and audit events | 3001 |
| AgentsService (`backend/AgentsService`) | Agents, territories, TC assignments and location history | 3002 |
| VisitsService (`backend/VisitsService`) | GPS check-in, photos, reports, check-out and visit history | 3003 |
| ReportsService (`backend/ReportsService`) | Dashboards, reports, CSV exports, audit logs and system settings | 3004 |
| PhoneDistributionService (`backend/PhoneDistributionService`) | Phone models, stock receipts, inventory, transfers, Phone Champion assignments, audit and partner integration API | 3005 |
| Frontend (`frontend/`) | React PWA served by Nginx | 5173 (dev) / 8080 (Compose) |

All backend services, shared code, scripts and the schema in `backend/prisma/schema.prisma` live under `backend/`; the frontend builds from `frontend/` and only needs the API Gateway. Each folder includes its own run instructions for operating independently. The root `compose.yaml` can still orchestrate both folders. PostgreSQL is external to Compose. The current visit-photo volume is local to one Docker host.

The Phone Distribution service reuses the existing DDIN login and database while maintaining separate phone stock workflows and a `PHONE_CHAMPION` role. Administrators manage phone models and receipts; TCs and Phone Champions can receive stock and hand phones to in-scope Agents. User-to-user transfers reserve inventory until recipient acceptance, while Agent handoffs are recorded as distributor-confirmed because Agents do not have portal access. The Agent cap defaults to two current assigned phones; sold and returned phones free a slot. See [the Phone Distribution service guide](backend/PhoneDistributionService/README.md) for lifecycle rules, API endpoints, partner signatures, environment values and deployment notes. The partner sales contract is provisional until the partner provides its final API documentation.

## Offline field workflow

TCs must sign in while connected once so the app can cache the application shell, their assigned territories, agents, checklist and geofence setting. Before field work, a TC selects the district and optional sectors, cells or villages to visit that day. At an agent's first visit, the TC selects the official sector, cell and village and records the precise GPS point. Later, one TC-requested relocation per agent can be approved by an Admin; any additional within-area moves are made by an Admin. A move clears the old GPS point, and the assigned TC records the new point on the agent's next visit before check-in. For a cross-district transfer, the destination TC receives a dashboard alert with the agent's phone number, calls to confirm the agent is present, and accepts or rejects the request. After acceptance, that TC records a fresh GPS location before starting a visit. Photos and reports are saved in browser IndexedDB. The app syncs completed visits when the connection returns, with foreground retries and Background Sync where the browser supports it.

The offline agent package is refreshed at login and when a connection returns. A TC switching devices must download their field package on each device. Keep the browser's site data until pending visits have synchronized. Browser GPS, camera access and service-worker installation require HTTPS in deployed environments; `localhost` is allowed for local use.

## Field progress and official territory data

The Overview navigation contains Irembo and Moola Plus network views. The selected network stays active while users open Agents, Visits and Reports. Irembo visits and field agents remain in this system's database; ReportsService keeps district, franchisee and transaction-count fields from the Irembo feed in a short-lived cache. Activity status is derived from the transaction count. Set `IREMBO_ACTIVITY_FEED_URL` in the local `.env` and the ReportsService deployment environment. Moola Plus agents are fetched read-only from the DDIN registry and enriched with counts from its per-agent manual-deposit report. ReportsService does not copy Moola Plus agents into the Irembo database. Existing Irembo rows must be kept because visits, location history, territory assignments and reports reference them. Configure `DDIN_REPORTS_API_BASE_URL`, `DDIN_AGENT_LIST_API_URL`, `DDIN_AGENT_DEPOSITS_API_URL`, `DDIN_FLOAT_BALANCE_API_URL`, `DDIN_API_KEY` (if required) and `DDIN_AGENT_LIST_CACHE_MS` for ReportsService. The DDIN API key is used only by ReportsService.

Both network overviews use the transaction thresholds: Active 80+, Transacting 30–79, Dormant 1–29 and Inactive 0. The Irembo feed includes `Total Transactions` but does not identify the count's date window. The Moola Plus API currently provides `countDeposit`, which counts manual deposits rather than all agent transactions, and does not expose a selectable month. Both views identify the source and avoid claiming a monthly total where the API does not specify one.

The Irembo dashboard uses one optional From/Through date range for its visit cards, field analysis, location activity and recent visits. A TC may record repeat visits at any time, online or offline. Only one visit per agent in a rolling three-month period counts toward performance and coverage metrics; additional visits stay in visit history and are marked as excluded. The system shows each TC's minimum weekday target by dividing their active assigned agents across the working days in the next three months. Weekday averages include dates with no completed agent visits so teams can compare both route volume and consistency.

The three-month visit metric rule requires the `20261109100000_three_month_visit_metrics` Prisma migration before deploying VisitsService and ReportsService. It marks existing repeat records as excluded while preserving them in history.

TCs can save a date, territory, agent target and optional route note as a field plan. The daily target starts from the TC's calculated minimum. The dashboard compares each planned day with unique agents reached in that area on that date. Plan records are scoped to the owning TC and require the `20261102100000_tc_visit_planning` Prisma migration to be applied before deploying the updated ReportsService.

Administrators can configure typed visit-report questions in Section A (IREMBO, required) and Section B (DDIN, optional). Saved questions load into the editor so Admins can keep, reorder, reclassify or remove them; historical report answers stay unchanged. The question schema is shared by online reports and the cached offline field package. The relocation and receiving-TC approval workflow requires the `20261103120000_agent_relocation_workflow` migration; allowing relocations to defer GPS capture until the next visit requires `20261104100000_relocation_gps_captured_on_visit`. Apply both before deploying AgentsService and VisitsService. The agent venue field requires `20261028110000_agent_venue`.

Dashboard totals use database aggregates instead of loading every visit into the ReportsService process. Agent and visit list responses select only fields used by those screens. The `20261103140000_read_path_performance` migration adds date and sort indexes for those queries.

The supplied territory register is stored in `backend/data/rwanda-territory-catalog.json` (30 districts, 416 sectors, 2,148 cells and 14,834 distinct village labels). Preview before importing with `npm --prefix backend run import:rwanda-territories:preview`; apply with `npm --prefix backend run import:rwanda-territories` after reviewing the preview. The importer reuses matched territory records, adds missing official sectors/cells/villages, standardizes known spelling variants, merges duplicate cell/village rows onto their official matches, removes cells and villages absent from the register, and redirects affected agent/plan references before cleanup. It deactivates the named demo TC accounts while preserving historical audit records. AgentsService and VisitsService reject ad hoc cell/village creation during online/offline field capture and bulk agent imports use only saved territories.

TCs can organize agents by assigned sector in **Sector WhatsApp groups**. The manual workflow opens WhatsApp for group setup, stores its invite link and prepares a phone-number-specific invite for each agent. Agents join through the WhatsApp invite link.

An optional Whapi.Cloud integration can create a group and add active agents with valid phone numbers. Configure the server-only `WHAPI_API_TOKEN` on AgentsService and restart the service to enable it. The TC must confirm that every agent being added agreed to join and to share their phone number with the provider. The system sends numbers only after that confirmation; phone numbers are visible to group members. Whapi can report participants that WhatsApp does not allow the account to add, and the saved invite link remains available for those agents to join themselves. If group creation times out after the provider may have created a group, the system blocks automatic retries so it does not create duplicates; an administrator must review the provider account first.

Whapi.Cloud connects using a linked WhatsApp device session. WhatsApp's guidance asks users to get permission before adding people to groups and warns that unauthorized automated groups can lead to account restrictions. Check the organization's privacy requirements, WhatsApp's current terms, and provider pricing before enabling this integration. The code does not create a provider account or connect a phone number.

## Visit photo uploads and request logs

Visit evidence is uploaded with `PUT /api/v1/visits/:visitId/photo`. The API Gateway forwards it to `visits-service`, which writes the file under `/app/VisitsService/uploads`; Compose persists that directory in the `visit-photos` named volume. The file itself is not stored in PostgreSQL. The frontend scales camera captures to at most 1280 pixels and shows upload progress. Failed uploads include a request ID that can be matched to service logs.

Follow slow requests, errors and photo uploads with:

```bash
docker compose logs -f --tail=200 api-gateway visits-service
```

Gateway log entries include the request ID, upstream service, status, duration and request size. VisitsService adds the photo byte count and separate time spent receiving the upload, looking up the visit and saving photo metadata. For larger deployments, replace the host-local `visit-photos` volume with shared object storage and serve images through a CDN before scaling VisitsService across hosts.

Compose runs the one-shot `db-migrate` service before starting the API services. It retries temporary database connection failures and blocks app startup if migrations cannot be applied. This prevents a new application image from serving requests against an old schema. Compose container checks use the lightweight `/health` liveness endpoints; the `/ready` endpoints remain available for database-readiness checks.

## Local setup

1. Copy `.env.example` to `.env` and set `DATABASE_URL`, `JWT_SECRET`, `JWT_REFRESH_SECRET`, `PII_ENCRYPTION_KEY` and the browser-facing `FRONTEND_URL`. Generate the PII key with `openssl rand -base64 32`, store it in a secrets manager and keep a secure backup. Use separate random JWT secrets outside development. Ensure the database hostname is reachable from the containers, and enable TLS for hosted PostgreSQL.
2. Install the shared backend dependencies with `npm ci --prefix backend`, then install each service package and the frontend package with `npm ci --prefix backend/ApiGateway`, `npm ci --prefix backend/AuthService`, `npm ci --prefix backend/AgentsService`, `npm ci --prefix backend/VisitsService`, `npm ci --prefix backend/ReportsService`, `npm ci --prefix backend/PhoneDistributionService` and `npm ci --prefix frontend`.
3. Apply pending migrations to the selected database:

   ```bash
   cd backend && npx prisma migrate deploy
   ```

4. Start the services with `./start-dev.sh`. It uses ports 3000–3004 and 5173 and exits if a port is occupied.

The demo seed script is blocked when `NODE_ENV=production`. It creates two demo TCs, each with a separate demo district and agent, plus the demo Admin if one does not exist. Run it only against a database reserved for demos: `DEMO_SEED_ENABLED=true npm --prefix backend run seed:demo`. New TC accounts use `TC_INITIAL_PASSWORD`, must change it at first sign-in, and the temporary password expires after 24 hours.

`npm --prefix backend run reset:demo` defaults to a dry run. It reports the demo records in scope and stops if another active TC or visit is linked to a demo territory. To apply a reviewed reset in a non-production demo environment, set `DEMO_RESET_ENABLED=true`, pass `--apply`, and set `DEMO_PHOTO_STORAGE_DIR` to the visit-photo volume path. The reset keeps `demo-admin`, removes the old demo records and photo files, then creates two new TC accounts with different territories and agents. Never run it against a shared or production database.

## Docker Compose

Set `.env` with a PostgreSQL URL reachable from the containers. Compose reads backend build context from `backend/` and the frontend build context from `frontend/`.

To run either side by itself, follow [frontend/README.md](frontend/README.md) or [backend/README.md](backend/README.md). The standalone frontend uses `VITE_API_URL` for the browser-reachable API Gateway. Set the backend's `FRONTEND_URL` to the frontend origin; the backend Compose setup uses an external PostgreSQL database and has no dependency on the frontend folder.

For a full local check against a separate PostgreSQL database, copy `local.env.example` to `.env.local` and start an isolated Compose project:

```bash
cp local.env.example .env.local
docker compose --env-file .env.local -p ddin-tc-local -f compose.yaml -f compose.local.yaml up --build -d
```

Open `http://localhost:8180`. The local stack uses its own PostgreSQL volume, binds the app to ports 8180 and 3030, and applies migrations only to that local database. It leaves the regular `8080`/`3000` stack and root `.env` configuration separate. Check startup with `docker compose --env-file .env.local -p ddin-tc-local -f compose.yaml -f compose.local.yaml ps`. Stop it with the same options and `down`; omit `-v` to keep the local database for the next run. The values in `local.env.example` are for local development only.

To add sample users and agents for a local sign-in, run:

```bash
docker compose --env-file .env.local -p ddin-tc-local -f compose.yaml -f compose.local.yaml exec -T -e NODE_ENV=development -e DEMO_SEED_ENABLED=true auth-service node src/seedDemoAccounts.js
```

The command prints a one-time initial password for `demo-admin`; the demo TCs use the temporary password in `.env.local` and must change it at first sign-in. It writes only to the isolated local database.

```bash
docker compose up --build -d
```

Open `http://localhost:8080`. Compose includes service health checks, restart policies and a persistent visit-photo volume. A one-shot initializer repairs the volume directory ownership before VisitsService starts; application containers run as non-root users. Keep the app behind an HTTPS reverse proxy or load balancer for field devices; point `FRONTEND_URL` at the public origin and restrict direct access to the host ports.

## Bulk registration and source workbook notes

An Admin can upload `.xlsx` or `.csv` files from **Bulk registration**. Preview displays rows ready to import, existing matches, warnings and held records before a separate commit. Agent rows create province/district/sector hierarchy and create cells and villages when those columns are present; rows are inserted in chunks. Repeat imports skip matching existing agent IDs and fill in missing contact and personal details. In the supplied March agent roster, valid Rwanda mobile numbers in `AGENT USERNAME` populate the agent phone field; explicit agent phone columns take priority, and next-of-kin phone stays separate. National IDs and next-of-kin details are encrypted with AES-256-GCM before storage, are only decrypted for Admin agent-detail views, and are removed from other API responses. Preserve `PII_ENCRYPTION_KEY` in a secrets manager and a secure backup; losing it makes those values unreadable. TC imports require existing districts and `TC_INITIAL_PASSWORD` to be configured in the server environment. Incoming TCs without confirmed contacts may use a blank phone and a reserved `@ddin.test` email; update their profile once their details are known. All TCs created by one or more imports share that temporary password, which is shown once, expires after 24 hours and must be changed at first sign-in. Deliver it securely and have each TC set a different private password.

The supplied agent workbook has more rows than its filename suggests and 77 repeated agent-code groups whose records conflict. The importer holds every row in those groups for review rather than choosing a person automatically. Blank sector values are imported without a sector and need correction before the agent can have a visit. The supplied TC list covers 25 districts; it does not assign a TC to five districts found in the agent workbook. Province spellings and the likely `Gastibo`/`Gatsibo` typo are normalized during import.

## Deployment and capacity

Before a public launch:

1. Use a managed PostgreSQL deployment with high availability, encrypted backups and point-in-time recovery. Apply Prisma migrations as a one-off release step, never from each app replica.
2. Put a TLS-terminating load balancer/reverse proxy in front of the frontend and API gateway. Keep internal service ports private and set the allowed browser origin.
3. Move uploaded visit photos from the Compose named volume to shared object storage before running more than one VisitsService replica. The current local volume is suitable for a single host only.
4. Run the stateless API containers on a managed container platform; add resource requests/limits, autoscaling, log aggregation, alerting and deployment health checks. Keep JWT/database and PII encryption secrets in a secrets manager. Back up the PII key separately from the database.
5. Verify database connection pooling and run capacity tests against the expected number of TCs and visits before setting production replica counts or an availability target.

The PDF also proposes Redis, Elasticsearch, object storage and a Kubernetes/Terraform/CI/CD path. This repository currently implements PostgreSQL, the Compose container setup, local photo storage, query indexes and application health checks; Redis, Elasticsearch, cloud object storage, infrastructure-as-code, CI/CD, automated blue/green deployment and load-test evidence are not configured here. Do not treat the PDF's 99.9% availability, 500 concurrent-user or response-time targets as verified for this codebase yet.

## Access levels

- **Admin:** user and territory administration, bulk registration, visit settings and audit trail.
- **Manager:** assigned management views and authorized agent/territory administration.
- **TC:** agents and visits in assigned districts; may register agents and record visits.
- **Champion:** agents and visit records linked to their assigned sector.
- **Agent:** own account profile in the current web app.

The API enforces roles and territory permissions independently of frontend navigation. Keep `.env` files and one-time credential exports out of source control. Rotate any secret that has been shared or exposed.
