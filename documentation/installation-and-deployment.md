# Installation and deployment guide

This guide describes how to run Ask Me locally, configure its optional providers and database-backed features, verify a build, and deploy the application using the repository's production workflow for a cPanel/Passenger host.

For architecture and application workflows, see the [project README](../README.md). For API contracts and code examples, see the [API reference and integration guide](api-reference.md).

## Contents

- [System requirements](#system-requirements)
- [Local development](#local-development)
- [Ollama setup](#ollama-setup)
- [Database setup](#database-setup)
- [Environment configuration reference](#environment-configuration-reference)
- [Testing and validation](#testing-and-validation)
- [Production build](#production-build)
- [Production deployment](#production-deployment)
- [Production environment considerations](#production-environment-considerations)
- [Logging and debugging](#logging-and-debugging)
- [Troubleshooting](#troubleshooting)

## System requirements

| Component | Local/deployment requirement |
| --- | --- |
| Node.js | Node 22 is used in the GitHub deployment workflow |
| pnpm | Corepack pnpm 12.16.1 is used for production builds and installs |
| TypeScript | Installed by pnpm; no global TypeScript installation is required |
| Database | MySQL or MariaDB for RAG, knowledge management, and legal features |
| Ollama | Required only for local answers or Ollama embeddings |
| Hosted provider | Optional for answer or Gemini embedding functionality |
| CourtListener | Optional API token for live citation lookup |
| Production hosting | A cPanel/Passenger-compatible environment with Node.js 22, SSH access, and an application user |
| Python 3 | Required to run the deployment helper tests |

## Local development

### Clone and install

Install Node.js 22 and Corepack. Verify the toolchain:

```sh
node --version
corepack pnpm@12.16.1 --version
```

Clone the repository and install the dependencies using the existing lockfile:

```sh
git clone https://github.com/doctorbronowski/askme.git
cd askme
corepack pnpm@12.16.1 install --frozen-lockfile
```

The `node_modules/` directory is generated locally, Git-ignored, and should not be committed.

### Configure the local environment

Create a local environment file from the example:

```sh
cp .env.example .env.local
```

Set the development environment and, if using Ollama, the local provider values:

```dotenv
NODE_ENV=development
API_PORT=3002
OLLAMA_BASE_URL=http://localhost:11434
OLLAMA_MODEL=llama3.2
```

**Local port alignment:** The Vite development server listens on `127.0.0.1:5175` and its current proxy targets the API at `127.0.0.1:3002`. The Express default is `3001`. The example above overrides the server port to `3002` to match Vite without modifying source or application configuration. If you intentionally choose port `3001` instead, change the Vite proxy target in `vite.config.ts` to match it.

The checked-in `.env.example` has `NODE_ENV=production`, so replace it for development. Keep `.env.local`, `.env`, API keys, database passwords, session secrets, and the CourtListener token out of source control. Restart the server after changes.

### Enable the features you plan to use

| Feature | Setup required |
| --- | --- |
| Direct questions using Ollama | [Ollama setup](#ollama-setup) and local answer model. |
| Hosted answers | Configured provider key, model, and applicable free-tier confirmation; see [Hosted-provider variables](#hosted-provider-variables). |
| RAG and knowledge management | [Database setup](#database-setup), a matching embedding provider, and an answer provider for RAG. |
| Knowledge editing | A configured admin password and session secret; see [Knowledge variables](#knowledge-variables). |
| Legal verification and analysis | Knowledge and legal migrations, applicable legal feature settings and upload mode; CourtListener token for live lookups. Legal analysis additionally requires the configured model/corpus for its selected mode. |

Prepare the required services before invoking their dependent endpoints. The legal seed command requires separately supplied input files; see [Seed legal opinions, when authorized](#seed-legal-opinions-when-authorized).

### Start the application

From the repository root, run:

```sh
corepack pnpm@12.16.1 dev
```

The command runs Vite and Express concurrently. Open `http://127.0.0.1:5175/`.

### Verify the local environment

With `API_PORT=3002`, test the Express service and the frontend proxy:

```sh
API_ORIGIN='http://127.0.0.1:3002'
APP_ORIGIN='http://127.0.0.1:5175'

curl --fail-with-body "${API_ORIGIN}/api/health"
curl --fail-with-body "${APP_ORIGIN}/api/providers"
curl --fail-with-body "${APP_ORIGIN}/api/capabilities"
```

Use the actual API port if you changed it. A successful health check indicates a local or configured hosted provider is available; provider metadata reports configuration rather than proof of a live answer request. The capabilities response indicates RAG availability and configured answer limits.

Validate the relevant workflows in the browser:

1. Open the dashboard and select **Ask Me**. Use an approved provider and a nonconfidential test question.
2. Open **RAG Knowledge Base** and check that the expected knowledge bases and articles load.
3. If RAG is available and the knowledge base contains articles, select **Ask Me w/RAG**, choose a prepared question, and compare the responses.
4. Verify **Legal Verifier** only when `LEGAL_ENABLED=true` and the database/migrations and configured upload mode are ready. Use the authorized sample PDF for sample mode.

Hosted-provider, embedding, and CourtListener calls can use service quotas; use only authorized provider configuration and test data.

### Developer commands

| Command | Purpose |
| --- | --- |
| `pnpm dev` | Run Vite and Express concurrently. |
| `pnpm dev:client` | Start Vite only. |
| `pnpm dev:server` | Start Express only. |
| `pnpm db:migrate:knowledge` | Create or validate the knowledge schema. |
| `pnpm db:migrate:legal` | Create or validate the legal schema. |
| `pnpm db:seed:legal` | Run or validate the legal seed once source artifacts are available. |

## Ollama setup

Install Ollama if you intend to use local answers or Ollama embeddings. Fetch the required models:

```sh
ollama pull llama3.2
ollama pull nomic-embed-text
```

Start the Ollama service if it is not already running:

```sh
ollama serve
```

Set:

```dotenv
OLLAMA_BASE_URL=http://localhost:11434
OLLAMA_MODEL=llama3.2
KNOWLEDGE_EMBEDDING_PROVIDER=ollama
```

The local answer and knowledge-embedding integrations accept only loopback Ollama URLs. Verify the configured models appear in `ollama list`. Stored embeddings must match the selected provider and 768 embedding dimensions; changing embedding providers requires a deliberate re-embedding strategy.

## Database setup

RAG and legal features require a MySQL or MariaDB database with a dedicated application user.

### Create the database and users

Create the database in your MySQL/MariaDB environment. Use a migration administrator with DDL privileges and a separate application user with the privileges needed by the application.

Example placeholders:

```dotenv
DB_HOST=127.0.0.1
DB_PORT=3306
DB_NAME=<database-name>
DB_USER=<application-user>
DB_PASSWORD=<application-password>
DB_ADMIN_USER=<migration-admin-user>
DB_ADMIN_PASSWORD=<migration-admin-password>
```

Do not run migration SQL with credentials printed in terminal logs or shell history.

### Run the knowledge migration

```sh
corepack pnpm@12.16.1 db:migrate:knowledge
```

This script requires `DB_ADMIN_USER` and `DB_ADMIN_PASSWORD`. Expected result: the general and legal knowledge-base tables and multi-base document association are created or validated. The script does not seed articles.

### Enable legal metadata

Run this migration only if you intend to use legal features:

```sh
corepack pnpm@12.16.1 db:migrate:legal
```

It creates or validates legal cases, citations, aliases, document links, the CourtListener cache, and request-log tables.

The repository includes manual SQL counterparts in `db/manual/` for controlled database changes. Before applying production DDL, verify a restorable backup, validate the migration on a compatible copy, inspect the resulting tables and grants, and apply only the reviewed operations to the intended database.

### Seed legal opinions, when authorized

**Required artifacts are not included in a fresh checkout described by this repository.** The seed plan refers to `data/legal/manifest.json` and legal source text that must be supplied separately.

Do not run the seed command until the manifest and source files are present and verified:

```sh
corepack pnpm@12.16.1 db:seed:legal -- --dry-run
```

A live seed requires the embedding provider and database credentials. Review the dry-run output and input provenance before running a live seed.

## Environment configuration reference

Configure the variables applicable to the features you are enabling. Keep runtime credentials and migration-administrator credentials separate. The defaults and validation ranges are implemented in `server/config.ts` and summarized in `.env.example`.

### Core environment variables

| Variable | Local default | Purpose |
| --- | --- | --- |
| `NODE_ENV` | none | `production` enables static serving, `/askme` base behavior, hosted-only providers, proxy trust, and answer rate limiting |
| `API_PORT` | `3001` | Express port outside Passenger. Set `3002` for the current Vite proxy; see [local configuration](#configure-the-local-environment). |
| `PORT` | unset | Passenger-supplied listening port; production should leave this unset if the host supplies it |
| `APP_BASE_PATH` | empty locally; `/askme` in production | Server mount prefix |
| `OLLAMA_BASE_URL` | `http://localhost:11434` | Ollama API base |
| `OLLAMA_MODEL` | `llama3.2` | Ollama answer model |
| `OLLAMA_TIMEOUT_MS` | `60000` | Ollama answer timeout |
| `HOSTED_PROVIDER_TIMEOUT_MS` | `60000` | Hosted provider timeout |
| `KNOWLEDGE_REQUEST_TIMEOUT_MS` | `75000` | RAG retrieval plus answer-generation deadline |

### Hosted-provider variables

| Variable | Purpose |
| --- | --- |
| `GROQ_API_KEY` | Server-only Groq credential |
| `GROQ_MODEL` | Exact Groq model ID |
| `GROQ_FREE_TIER_CONFIRMED` | Set to `true` to enable the Groq adapter |
| `OPENROUTER_API_KEY` | Server-only OpenRouter credential |
| `OPENROUTER_MODEL` | Exact OpenRouter model; free models may require `:free` |
| `GEMINI_API_KEY` | Server-only Gemini credential |
| `GEMINI_MODEL` | Exact Gemini answer model |
| `GEMINI_FREE_TIER_CONFIRMED` | Set to `true` to enable the Gemini answer adapter |

The provider registry does not make a provider available until both the credential and model are present and the provider-specific free-tier setting is satisfied. The UI marks unconfigured providers unavailable.

### Database variables

| Variable | Default or requirement |
| --- | --- |
| `DB_HOST` | `127.0.0.1` |
| `DB_PORT` | `3306` |
| `DB_NAME` | Required |
| `DB_USER` | Required for the application pool |
| `DB_PASSWORD` | Required for the application pool |
| `DB_ADMIN_USER` | Required only for migration scripts |
| `DB_ADMIN_PASSWORD` | Required only for migration scripts |
| `DB_POOL_SIZE` | `5` |

### Knowledge variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `KNOWLEDGE_ADMIN_PASSWORD` | unset | Enables knowledge mutations |
| `KNOWLEDGE_ADMIN_SESSION_SECRET` | unset | Signs the knowledge session; minimum 32 characters |
| `KNOWLEDGE_ADMIN_SESSION_HOURS` | `8` | Session lifetime |
| `KNOWLEDGE_EMBEDDING_PROVIDER` | `gemini` in production-style lookup; Ollama otherwise where resolved | Preferred provider for new/retrieved embeddings |
| `ASK_ME_RAG_BASE_SLUG` | `general` | Knowledge base used for Ask Me RAG |
| `KB_DOCUMENTS_PAGE_SIZE` | `10` | Knowledge document list page size |
| `KB_JSON_BODY_LIMIT` | `768kb` | Knowledge JSON body limit |
| `RAG_MAX_RESULTS` | `5` | Maximum RAG matches |
| `RAG_MAX_CONTEXT_BYTES` | `16000` | Maximum source context sent to the answer model |
| `RAG_MIN_SIMILARITY` | `0.6` | Minimum cosine similarity |
| `RAG_MAX_QUESTION_CHARS` | `500` | Maximum answer question length |
| `RAG_INCOMPLETE_POLICY` | `fail` | `fail` or `partial` when scan budgets expire |

### Legal variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `LEGAL_ENABLED` | `false` | Enables `/api/legal` routes |
| `LEGAL_UPLOAD_MODE` | `sample` | `sample`, `authenticated`, or `public` citation-upload access |
| `LEGAL_SAMPLE_SHA256` | Repository sample digest | Authorizes the configured sample PDF |
| `LEGAL_UPLOAD_MAX_BYTES` | `2097152` | Maximum uploaded PDF size |
| `LEGAL_PDF_MAX_PAGES` | `10` | Maximum pages parsed |
| `LEGAL_MAX_OCCURRENCES` | `50` | Maximum supported citation occurrences |
| `LEGAL_RATE_LIMIT` | `6` | Legal requests per window |
| `LEGAL_RATE_WINDOW_MS` | `60000` | Legal rate-window duration |
| `COURTLISTENER_API_TOKEN` | unset | CourtListener API credential |

The remaining legal, CourtListener, retrieval, article-import, answer, unlock, timeout, and database tuning variables are documented in `.env.example` and validated in `server/config.ts`.

## Testing and validation

Run:

```sh
pnpm run lint
pnpm test
pnpm run build
```

- `pnpm run lint` runs Biome lint checks.
- `pnpm test` runs `server/*.test.ts` with Node's test runner.
- `pnpm run build` runs the TypeScript project builds and Vite production build.

Deployment helper tests can be run separately:

```sh
python3 -B .github/deploy/test_remote.py
```

Expected results: lint and tests complete successfully and the build produces `dist/`. Review `git status` and verify there are no unintended generated changes. The deployment workflow checks for both unstaged and staged diffs after building.

## Production build

```sh
pnpm run build
```

The build:

1. Runs TypeScript project builds.
2. Builds Vite assets into `dist/`.
3. Uses the Vite production base `/askme/`.

Verify the client build and required source asset:

```text
dist/index.html
dist/assets/<generated files>
public/sample_court_brief.pdf
```

Verify the sample PDF exists in `public/` before deployment and is available at the expected deployed static-asset location. The Vite build copies or references it according to the project’s configuration.

## Production deployment

### Deployment architecture

The implemented production workflow is specific to the configured cPanel/Passenger shared-hosting environment:

```mermaid
flowchart LR
    GitHub["GitHub Actions"]
    SSH["Pinned SSH connection"]
    Remote["Application root"]
    Passenger["Passenger Node app"]
    Host["Hoffman ITS hostnames"]

    GitHub -->|"Release archive"| SSH
    SSH --> Remote
    Remote --> Passenger
    Passenger --> Host
```

The deployed application is intended to serve both:

- `https://www.hoffmanits.com/askme`
- `https://hoffmanits.com/askme`

The production Express server serves `dist/` and mounts the API under `/askme` (also accepting root-mounted routes where the host strips the prefix). Passenger supplies `PORT`. This workflow is specific to the configured hosting environment, not a general hosting recipe.

### Workflow and release contents

The deployment is started manually from the repository's GitHub Actions workflow.

It:

1. Requires a branch selection.
2. Runs deployment helper tests.
3. Installs dependencies with pnpm 12.16.1.
4. Runs lint, tests, and build.
5. Requires no Git diff or staged diff after the build.
6. Creates a release archive containing `app.js`, package manifests, server TypeScript files, and `dist/`.
7. Uploads a checked release archive and remote helper over SSH.
8. Restarts Passenger and verifies provider and release endpoints on both hostnames.

### GitHub environment configuration

Create the GitHub `production` environment and configure:

| GitHub setting | Type | Purpose |
| --- | --- | --- |
| `DEPLOY_SSH_KEY` | Secret | Dedicated deployment private key |
| `DEPLOY_KNOWN_HOSTS` | Variable | Pinned server host key entry |
| `DEPLOY_HOST` | Variable | Deployment hostname |
| `DEPLOY_PORT` | Variable | SSH port |
| `DEPLOY_USER` | Variable | cPanel/application user |
| `DEPLOY_INSTALLER_SHA256` | Variable | SHA-256 of the approved production installer |

Restrict environment access to authorized branches and reviewers. Anyone able to dispatch the workflow may initiate a deployment using its configured SSH key; restrict that ability.

### Production server setup

The repository’s remote implementation uses host-specific paths. In the following examples, `$HOME` represents the configured application account’s home directory:

- Application root: `$HOME/askme`
- Deployment state: `$HOME/.askme-deploy`
- Node virtual environment: `$HOME/nodevenv/askme/22/`
- Startup file: `app.js`
- Application base: `/askme`
- Passenger restart marker: `$HOME/askme/tmp/restart.txt`

These are deployment-specific locations, not generic defaults. Confirm the actual paths in the remote helper and hosting configuration before adapting the workflow to another account. Replacing the displayed placeholders does not change the checked-in implementation.

Create the cPanel Node.js application with Node 22 and:

- Application root `$HOME/askme`
- Application URL `hoffmanits.com/askme`
- Startup file `app.js`
- Production mode

Do not set `PORT` manually unless the hosting provider requires an app-specific setting; Passenger supplies it.

### Prepare the production installer

`scripts/install-production.sh` activates the server virtual environment and installs production dependencies:

```sh
/bin/bash "$HOME/askme/scripts/install-production.sh"
```

The installer is deliberately outside the workflow-managed release archive. Upload it manually, ensure it is a regular file owned by the application user with no group/world write permission, and update `DEPLOY_INSTALLER_SHA256` after an approved change.

### Deploy a release

Before deploying, verify the intended branch, production environment, database backup and migration/seed state, SSH settings, and approved installer checksum. The workflow packages and deploys application files; migrations and seed preparation are separate operator responsibilities.

1. Open **Actions** in the repository.
2. Select the production deployment workflow and run it for the intended branch.
3. Review the run summary for lint, test, build, release archive, installer, restart, and verification results.

Expected result: the workflow succeeds, the intended release is active, and the provider and release endpoints respond.

The workflow verifies:

- `/askme/api/providers`
- `/askme/api/release`
- Both configured hostnames
- SSH host key and installer hash
- Archive hash
- Dependency installation
- Passenger restart

### Verify the deployment

The workflow checks both configured hostnames. For manual verification, use the public deployment's actual application base URL:

```sh
APP_BASE_URL='https://hoffmanits.com/askme'
curl --fail-with-body "${APP_BASE_URL}/api/providers"
curl --fail-with-body "${APP_BASE_URL}/api/release"
```

Confirm the expected hosted providers are configured and the release identifier matches the deployed commit. Repeat verification on the other configured hostname. Open the dashboard and verify the routes for direct answers, the knowledge base, and the enabled legal feature. Provider metadata alone does not establish that a hosted request will succeed; undertake a nonconfidential test request only using authorized provider access.

### Rollback

The remote helper backs up affected managed files and attempts rollback if installation or health verification fails. It records private recovery state in `$HOME/.askme-deploy/in-progress.json` when rollback cannot complete.

Do not start another deployment while an unfinished recovery record exists. A first release with no prior release identity requires manual verification. The repository also requires manual review for any rollback that cannot restore and verify the previous release.

## Production environment considerations

- Set `NODE_ENV=production`.
- Leave `PORT` for Passenger unless hosting documentation requires another setting.
- Set `APP_BASE_PATH=/askme`.
- Configure only hosted providers you have verified and authorized.
- Set database credentials and knowledge/legal settings on the cPanel application.
- Set a strong, unique `KNOWLEDGE_ADMIN_PASSWORD` and at least 32-character `KNOWLEDGE_ADMIN_SESSION_SECRET`.
- Set `ANSWER_RATE_LIMIT` and `ANSWER_RATE_WINDOW_MS` according to provider quotas.
- Apply reviewed database migrations before deploying application features that require new tables, and coordinate backups and rollback separately.
- Restart Passenger after environment or migration changes.
- Keep hosted-provider and database quotas separate from application rate limiting.
- Do not enable billing or a paid provider model implicitly; provider configuration must reflect approved access.

## Logging and debugging

Local output appears in the Express terminal. Production uses cPanel/Passenger logs and application `console.error` calls.

- Check provider and database configuration before provider troubleshooting.
- Use `/api/health`, `/api/providers`, and `/api/capabilities`.
- Use the browser network panel to confirm status codes and JSON error shapes.
- Server logs include service failures and database errors but should not contain credentials or raw questions.
- Legal and RAG failures may include stable error codes intended for clients.

## Troubleshooting

### Port mismatch

Symptom: browser API calls reach Vite or fail to reach Express.

Follow [Configure the local environment](#configure-the-local-environment). Confirm the Vite proxy target and Express listener match, restart development, and recheck the proxy through `http://127.0.0.1:5175/api/providers`.

### Ollama unavailable

Symptom: health returns unavailable or `/api/answer` returns `503`.

1. Check `OLLAMA_BASE_URL`.
2. Run `ollama serve`.
3. Confirm the configured model exists:

   ```sh
   ollama list
   ```

4. Pull the model if needed:

   ```sh
   ollama pull llama3.2
   ```

### Database connection failure

Symptom: knowledge operations or capabilities return `503`.

1. Confirm `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, and `DB_PASSWORD`.
2. Verify the database server is reachable.
3. Verify migrations have created the required tables.
4. Confirm the application user has read/write privileges.

### Embedding mismatch

Symptom: ingestion or RAG returns an embedding-model conflict.

1. Confirm `KNOWLEDGE_EMBEDDING_PROVIDER`.
2. Inspect stored `embedding_model` and `embedding_dimensions` values.
3. Re-embed the knowledge base only after verifying that the provider and model are intentional.
4. Restart after environment changes.

### Knowledge writes return `401`

Unlock the knowledge session through `/api/knowledge/auth/unlock` with the configured password. A `403` usually indicates a missing application header, origin mismatch, or absent cookie. See [Unlock knowledge administration](api-reference.md#unlock-knowledge-administration).

### Legal routes return `404`

If you intend to enable legal features, set `LEGAL_ENABLED=true` and restart the server after verifying the legal migrations and applicable upload settings.

### Legal sample upload rejected

Confirm:

- The upload is a valid PDF.
- It is within `LEGAL_UPLOAD_MAX_BYTES`.
- `LEGAL_UPLOAD_MODE=sample` and its SHA-256 matches `LEGAL_SAMPLE_SHA256`, or use the appropriate authenticated/public configuration.
- `X-Askme-Request: 1` is present.

### Production route or health failure

1. Confirm the Passenger app has restarted.
2. Check `/askme/api/providers`.
3. Check `/askme/api/release`.
4. Verify cPanel environment variables.
5. Verify both hostnames and SSL routing.
6. Review the deployment helper or Passenger logs.
