# DDIN TC backend

This folder contains the API Gateway, Auth, Agents, Visits, Reports and Macye Macye Phone Distribution services, shared backend modules, Prisma schema and migrations, import data, and Docker files. The backend builds and runs from this folder without reading frontend or repository-root files. PostgreSQL remains an external dependency and must be reachable from the containers. See [PhoneDistributionService/README.md](PhoneDistributionService/README.md) for phone stock rules, permissions and the provisional partner API contract.

## Run the backend with Docker

Copy `.env.example` to `.env`. Set `DATABASE_URL`, `JWT_SECRET`, `JWT_REFRESH_SECRET` and `PII_ENCRYPTION_KEY`; configure any optional external API credentials as needed. New user accounts and Phone Champions receive a sign-in link and unique temporary password by email. Set `PUBLIC_APP_URL` and the `SMTP_*` values from your email provider; if delivery fails, the create screen displays the temporary password for secure manual sharing. Keep `FRONTEND_URL` set to the exact browser origin or comma-separated origins allowed to call the API. The local defaults allow the frontend at `http://localhost:8080` and the Vite development server at `http://localhost:5173`.

From this folder, run:

```bash
docker compose up --build -d
```

Compose builds all backend services from this folder, applies Prisma migrations before starting the API services, and exposes the API Gateway on port `3000`. Visit photos persist in the `visit-photos` Docker volume. The database is not created by this Compose file; point `DATABASE_URL` to a PostgreSQL database available to the containers.

## Service environment files

The backend root `.env.example` lists the variables used by the Docker Compose stack and localhost service URLs for direct runs. Copy it to `.env` when running Compose or launching services from this folder. Each service also has its own `.env.example` for running that service directly from its folder; copy the matching example to `.env` and provide its values. Services load their own `.env` first and then use the backend root `.env` for missing values, regardless of the working directory. Existing process variables, including Docker Compose's injected values, take precedence. These examples contain placeholders only. Keep real credentials and keys in untracked `.env` files or your deployment secret manager.

## Gasabo demo visit agents

The `seed:demo-gasabo-agents` command creates three clearly labeled demo agents in Gasabo. It is idempotent and requires `DEMO_SEED_ENABLED=true`; production-mode containers also require `DEMO_SEED_ALLOW_PRODUCTION=true` as an explicit confirmation. The records are marked `isDemo`, never receive GPS coordinates, and are excluded from agent, coverage, and performance totals. Their check-ins use the `DEMO` location status and require a live server connection. Use these records for partner demonstrations only.

## Backend contents

- `ApiGateway/` routes browser requests to the backend services.
- `AuthService/`, `AgentsService/`, `VisitsService/`, `ReportsService/` and `PhoneDistributionService/` hold service source and package manifests.
- `shared/`, `prisma/`, `scripts/` and `data/` contain modules and inputs used by the backend; they are all inside this folder.
- `compose.yaml` and the service Dockerfiles build the backend independently of the frontend.

To build locally without Compose, install the backend root dependencies and each service's dependencies from this folder, then generate the Prisma client and apply migrations with `npx prisma migrate deploy`. For a complete local stack, Docker Compose is the simplest run path.
