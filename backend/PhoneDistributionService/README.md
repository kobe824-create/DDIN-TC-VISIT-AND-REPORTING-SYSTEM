# Macye Macye Phone Distribution

Macye Macye is a stock intake and distribution service inside the existing DDIN platform. It shares the existing PostgreSQL database and JWT login, while keeping phone business logic in its own Express service. Sales themselves remain in the partner sales system; this service records a phone as sold only after receiving a signed sale event.

## Roles and scope

- `ADMIN` can manage phone models, register receipts, inspect all inventory and audit events, manage Champion assignments, and send central stock to TCs or Phone Champions.
- `TC` can see phones held by their account and by active Agents in assigned districts, register/manage Phone Champions in those territories, accept transfers, and hand phones to in-scope Agents.
- `PHONE_CHAMPION` is a separate role for this module. It can see its stock and Agents in its assigned territory, accept transfers, and hand phones to those Agents. It does not expose the legacy TC Daily Tool pages. The existing `CHAMPION` role is unchanged.
- Agents remain final recipients and do not receive this service’s management UI or credentials.

New Phone Champion accounts receive a unique temporary password by email with the system sign-in link. The password expires after 24 hours and must be changed at first sign-in. The creation screen also shows the password once, so an administrator can share it securely if email delivery is not configured or fails. An existing account is reused only when the account already has the Phone Champion role and its email matches; existing accounts keep their current password. Conflicting or ambiguous accounts are rejected for administrator review; this service does not create a duplicate or silently change an existing role.

## Stock and transfer rules

Every phone is a separate row with a model, receipt, IMEI 1, IMEI 2, status, current holder and movement history. New receipts require both valid 15-digit IMEIs; the serial-number column remains available for existing records and integrations. PostgreSQL constraints and a transaction-scoped advisory lock prevent duplicate identifiers. A phone cannot be held by both a user and an Agent. The phone record and its audit/movement rows are written in the same database transaction for receipts, transfers, status changes and confirmed sales.

Organization stock is `AVAILABLE`. A transfer to a TC or Phone Champion is `PENDING`: it reserves the selected phones, and only the recipient can accept or reject it. The sender can cancel it. Completion or rejection releases the reservation atomically, and an in-process Server-Sent Events channel prompts both users’ browsers to refresh. Agents do not sign in to this portal, so a TC/Champion’s submission to an Agent records a distributor-confirmed physical handoff immediately. The UI labels that action accordingly.

The default Moola Plus Agent allocation cap is three current `ASSIGNED` phones and can be changed with `PHONE_AGENT_ALLOCATION_LIMIT`. Only Agents returned by the authorized Moola Plus roster can receive phone stock; Irembo Agents cannot be selected for new phone handoffs. TC and Phone Champion accounts have no allocation cap. The service locks the Moola Plus agent row while checking and applying the transfer. Sold and returned phones no longer count: sold events clear the holder, and an administrator return clears it. A return is not silently made available; an administrator reviews and marks it available before it can be reissued.

Phone lifecycle statuses are `AVAILABLE`, `ASSIGNED`, `SOLD`, `RETURNED`, `DAMAGED`, `LOST`, and `UNDER_INVESTIGATION`. A pending transfer is a separate reservation state attached to the phone and is shown alongside its status. Transfer status is `PENDING`, `ACCEPTED`, `REJECTED`, `CANCELLED`, or `EXPIRED` (expiry is reserved for a future policy; transfers do not auto-expire today).

## Browser API

The API Gateway exposes the service under `/api/v1/phone-distribution`; browser requests use the existing `Authorization: Bearer <DDIN JWT>` header. Role and territory checks run in this service as well as in frontend navigation.

| Method and path | Purpose | Access |
| --- | --- | --- |
| `GET /dashboard` | Inventory counts and model breakdown for the caller’s scope; Admin also receives current allocation groups | Admin, TC, Phone Champion |
| `GET /inventory` | Paginated inventory; supports `search`, `status`, `modelId`, `fromDate`, `toDate`, `holderRole`, `holderUserId`, `agentId`, and `transferStatus` | Admin, TC, Phone Champion |
| `GET /inventory/:id/history` | Full phone receipt and movement history | Scoped inventory access |
| `GET /models` | Phone models | Admin, TC, Phone Champion |
| `GET /agents` | Paginated, territory-scoped eligible Moola Plus roster with phone allocation counts | Admin, TC, Phone Champion |
| `POST /models`, `PATCH /models/:id` | Create/edit/deactivate a model | Admin |
| `POST /models/:id/image` | Upload an optional JPG, PNG or WebP image (5 MB maximum) | Admin |
| `POST /receipts` | Register a supplier receipt and 1–500 phones with both valid 15-digit IMEIs | Admin |
| `GET /transfers` | Transfer history and requests in the caller’s scope; optional `status` filter | Admin, TC, Phone Champion |
| `POST /transfers` | Request a user-to-user transfer or record an Agent handoff | Admin (central stock to user), TC, Phone Champion |
| `POST /transfers/:id/accept`, `/reject`, `/cancel` | Review a pending transfer | Recipient accepts/rejects; sender or Admin cancels |
| `GET /champions`, `POST /champions` | View or register/manage Phone Champion assignments | Admin, TC (own scope) |
| `POST /champions/:assignmentId/deactivate` | End an assignment after stock and pending transfers are cleared | Admin, supervising TC |
| `GET /audit` | Searchable, date/action-filtered audit history | Admin |
| `GET /sale-notifications` | Search incoming sale notifications by status, IMEI, sale, notification or agent; each notification is listed once with retry history | Admin |
| `GET /dashboard/details/:metric` | Paginated details for overview cards, including seller, customer and lifecycle for confirmed sales | Admin |
| `GET /events` | Server-Sent Events for transfer changes | Admin, TC, Phone Champion |

Stock receipt example:

```json
{
  "supplier": "Partner Company",
  "receivedAt": "2026-12-18",
  "reference": "DELIVERY-0042",
  "notes": "Optional notes",
  "phones": [
    { "modelId": "<phone-model-uuid>", "imei": "<valid-15-digit-imei-1>", "imei2": "<valid-15-digit-imei-2>" },
    { "modelId": "<another-model-uuid>", "imei": "<valid-15-digit-imei-1>", "imei2": "<valid-15-digit-imei-2>" }
  ]
}
```

Transfer example:

```json
{
  "phoneIds": ["<phone-uuid-1>", "<phone-uuid-2>"],
  "recipientUserId": "<tc-or-phone-champion-uuid>",
  "reason": "Distribution to the assigned district"
}
```

Use `recipientMoolaAgentId` instead of `recipientUserId` for a Moola Plus Agent handoff. Exactly one recipient is required. The backend checks the agent against the current scoped DDIN Moola Plus roster, verifies the current phone holder and transfer state, and enforces the Moola Plus Agent cap; frontend validation is not authoritative.

## Provisional partner sales API contract (v1)

The partner’s final sales API document was not part of this feature request. These versioned endpoints are the proposed integration contract and should be aligned with the partner before the sales system is pointed at them.

### Incoming sale event

`POST /api/v1/phone-distribution/integrations/v1/sales` accepts JSON with a timestamped HMAC signature. The service rejects missing configuration, invalid signatures, timestamps older than five minutes, unknown identifiers, a seller that does not currently hold the phone, and a phone that is not currently assigned. Agent sellers must be the phone’s current Moola Plus holder. `eventId` is unique and idempotent: the same event for the same phone returns a successful `duplicate: true` response; reusing it for another phone returns `409`.

Headers:

```text
Content-Type: application/json
X-Phone-Timestamp: <unix-seconds-or-ISO-8601-timestamp>
X-Phone-Signature: sha256=<lowercase-hex-hmac>
```

Signature input is the exact string `<timestamp-header>.<raw-request-body>`, signed with HMAC-SHA256 using `PHONE_SALES_WEBHOOK_SECRET`. The raw JSON bytes must be signed exactly as sent.

```json
{
  "eventId": "sale-event-7d8b",
  "serialNumber": "SERIAL-0042",
  "imei": "123456789012345",
  "model": { "brand": "Example", "name": "Model X" },
  "saleReference": "SALE-2026-1042",
  "soldAt": "2026-12-18T12:30:00Z",
  "seller": { "type": "AGENT", "id": "<agent-uuid>" }
}
```

`model` is optional; when provided, it must match the registered model. Set `seller.type` to `USER` for a TC or Phone Champion and use that account’s UUID, or `AGENT` and use the Moola Plus roster agent id. On acceptance the service changes status to `SOLD`, clears the current holder, and stores the sale reference, sale timestamp, external event id, audit entry and movement record atomically.

### DDIN sale notification payload

`POST /api/v1/phone-distribution/integrations/v1/sale-notifications` accepts the partner’s notification shape below using the same timestamped HMAC headers and `PHONE_SALES_WEBHOOK_SECRET` as `/sales`. The signature is calculated over `<timestamp-header>.<exact-raw-request-body>` with HMAC-SHA256. The partner's `agent.id` is resolved against the DDIN ID directory and must agree with `agent.name`. `notificationId` and `attempt` are stored for every delivery attempt; `(notificationId, attempt)` is idempotent. The admin notification list groups retries by notification ID and includes each attempt’s status and time. The sale ID is also used as the sale-event idempotency key, so retries cannot mark a phone sold twice.

```json
{
  "notificationId": 2,
  "attempt": 1,
  "agent": { "id": 4, "name": "Test Agent", "username": "test.agent" },
  "customer": { "firstName": "TEST", "lastName": "CUSTOMER", "msisdn": "250780000001" },
  "sale": {
    "id": 1,
    "onboardDate": "2026-12-03T08:15:30.250Z",
    "deviceName": "Rimo Plus",
    "imei": "860000000000001",
    "loanTitle": "ISL5-9Months",
    "downPayment": 24900,
    "loanAmount": 303750,
    "storeName": "Test Store",
    "storeAddress": "Kigali",
    "repName": "Test Agent"
  }
}
```

The resolved DDIN ID is stored separately in `PhoneSaleNotification.agentId`; `agentCode` retains the partner-provided identifier. A valid, signed partner sale is authoritative for an assigned phone with no pending transfer, even when local stock still names a TC, Champion, or legacy Agent as its holder. If the phone is held by a TC or Champion account, the sale event records that account as its single seller (`sellerUserId`); otherwise it records the partner seller (`sellerMoolaAgentId`). The partner's verified agent ID remains in the notification and audit context for reconciliation. This lets TCs sell from their assigned stock while preserving the source-system identity and honoring the database's one-seller-per-sale rule. A TC-held sale does not need a second Moola agent profile upsert because the TC account is the local seller record. The audit event records the holder that was stored locally. Direct Moola Plus ID matches and legacy name/phone matches are retained as audit details. Territory is not used as identity because agents can relocate. The service rejects an unknown/mismatched DDIN ID and name, a phone that is not assigned, a phone with a pending transfer, and conflicting sale IDs. If the lookup endpoint is temporarily unavailable, the service returns `503` so the sender can retry. An identical rejected payload may be replayed with the same attempt number after the underlying data is corrected; a changed payload must use the next attempt number. Unexpected processing errors are recorded against the attempt and can be safely retried with the same payload and attempt number. On success the service atomically records a `PhoneSaleEvent`, writes the phone movement and audit entry, changes status to `SOLD`, and clears every holder field. A successful first delivery returns `201` with `status: "PROCESSED"`; a completed repeat returns `200` with `duplicate: true`.

### Outgoing Agent stock query

`GET /api/v1/phone-distribution/integrations/v1/agent-stock?page=1&limit=50&search=<agent>` requires `Authorization: Bearer <PHONE_STOCK_API_TOKEN>`. It returns paginated active non-demo Agent stock, phone identifiers and models, assignment time, total row count, and a per-Agent phone count summary. Only currently assigned phones are included. The partner should cache only as allowed by its stock freshness requirements and must protect serial/IMEI values as sensitive identifiers.

Both partner credentials are optional for the internal stock-management UI. Until the partner confirms its API contract, keep these routes disabled by leaving their secrets unset. Generate independent secrets, for example with `openssl rand -hex 32`; never use the DDIN JWT secret as an integration key.

## Environment, files and deployment

Compose variables:

| Variable | Purpose | Default |
| --- | --- | --- |
| `PHONE_AGENT_ALLOCATION_LIMIT` | Maximum current phones per Agent | `3` |
| `DDIN_AGENT_ID_LOOKUP_URL` | DDIN endpoint used to resolve incoming agent codes/names to real agent IDs | `https://core-api.ddin.rw/v1/agency/thirdpartyagency/services/ddin/agents/list` |
| `DDIN_AGENT_ID_CACHE_MS` | How long the resolved DDIN agent list is cached in memory | `300000` |
| `PHONE_SALES_WEBHOOK_SECRET` | HMAC secret for incoming sales events | unset (sales route returns `503`) |
| `PHONE_STOCK_API_TOKEN` | Bearer token for outgoing Agent stock queries | unset (stock route returns `503`) |
| `PHONE_IMAGE_DIR` | Phone model image storage directory | `/phone-images` in Compose |

New account email uses `PUBLIC_APP_URL`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, and `SMTP_FROM`. Set `SMTP_SECURE=true` for implicit TLS SMTP (usually port 465); port 587 normally uses STARTTLS with `SMTP_SECURE=false`. Keep these credentials in the deployment `.env` or secret manager. The same mail settings are used by AuthService for individually created accounts and bulk TC imports.

The root and backend Compose files include `phone-distribution-service`, a health check, gateway proxy/readiness, a persistent `phone-model-images` volume and the existing one-shot `db-migrate` dependency. Apply the new Prisma migration before the service starts. The service Dockerfile generates the Prisma client from the shared backend schema.

Direct service development: install `backend/PhoneDistributionService` dependencies, install/generate the backend Prisma client, and set `DATABASE_URL`, `JWT_SECRET`, `PORT`, and optionally the integration settings. The frontend path is `/phone-distribution`; only `ADMIN`, `TC`, and `PHONE_CHAMPION` see it. New Phone Champions are redirected into this portal after their first required password change.

Run migration and service checks from the backend folder:

```bash
npx prisma validate
npx prisma migrate deploy
npm --prefix PhoneDistributionService start
```

Images currently use a single-host Docker named volume. Before running multiple service replicas on different hosts, move phone model images to shared object storage. Server-Sent Events are in-memory per service process; with multiple replicas, use a shared pub/sub transport or route each user’s connection to the same replica before scaling out.
