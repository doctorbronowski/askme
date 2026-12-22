# Ask Me

Ask Me is a full-stack AI demonstration that lets developers explore how language-model answers change when they are grounded in retrieved information, and how citation verification can be performed separately from AI-generated analysis.

The application combines a React and TypeScript interface with an Express API, optional local and hosted AI providers, and a MySQL/MariaDB knowledge store. Provider credentials remain on the server.

**[Explore the live demo](https://hoffmanits.com/askme/)** — choose a workflow from the dashboard. The public deployment uses hosted answer providers; available models and capabilities depend on its configuration.

[![AI Demo dashboard showing Ask A Question Demo, Ask Me w/RAG, Legal Citation Verifier, and RAG Knowledge Base](documentation/images/askme-dashboard.jpg)](documentation/images/askme-dashboard.jpg)

*The dashboard introduces the four application workflows.*

AI-generated answers may be incomplete or incorrect. The legal citation verifier is a software demonstration, not legal advice; it does not assess whether a case remains good law or determine whether an argument is legally correct. Hosted providers may receive questions, conversation history, and retrieved excerpts. Do not submit confidential information; provider limits and possible charges apply.

## Documentation

| Document | Purpose |
| --- | --- |
| [API reference and integration guide](documentation/api-reference.md) | Request and response contracts, provider discovery, RAG, knowledge management, legal API, authentication, and integration examples. |
| [Installation and deployment guide](documentation/installation-and-deployment.md) | Environment setup, database migrations, local Ollama, development checks, and production deployment. |

## Contents

- [Application walkthrough](#application-walkthrough)
- [Features and access](#features-and-access)
- [Technology stack](#technology-stack)
- [Architecture](#architecture)
- [Routes](#routes)
- [Repository structure](#repository-structure)
- [Quick start](#quick-start)
- [Developer workflows](#developer-workflows)
- [Known limitations](#known-limitations)

## Application walkthrough

Open the [live demo](https://hoffmanits.com/askme/) to explore the following workflows.

### Ask a question

Select **Ask Me**, choose an available AI provider, enter a question, and select **Get an answer**. Follow-up questions include a bounded amount of recent conversation history held in browser memory.

<details open>
<summary>Question interface</summary>

![Ask Me interface with a hosted provider selected, a sample question about RAG, character limits, and a Get an answer button](documentation/images/askme-question.jpg)

</details>

### Compare answers with and without RAG

Select **Ask Me w/RAG**, choose an available provider and a prepared question, then select **Compare with and without RAG knowledge base**. The application sends two independent answer requests, one without retrieval and one with it.

Questions about a fictional company's employee policies demonstrate why a general-purpose model may lack the information contained in a private knowledge base. RAG retrieves relevant stored chunks and includes excerpts as context for the selected model. Retrieval can also return insufficient or incomplete evidence; a grounded response is not a guarantee of correctness.

<details open>
<summary>RAG comparison interface</summary>

![RAG comparison form with a prepared fictional employee vacation policy question and a comparison button](documentation/images/askme-rag-comparison.jpg)

</details>

### Browse knowledge bases

Select **RAG Knowledge Base** to browse the General knowledge base or Legal opinions. Select **Inspect** to review an article. Adding, deleting, previewing URL imports, and re-embedding articles require an unlocked admin session.

<details open>
<summary>Knowledge-base interface</summary>

![Public knowledge-base view listing sample articles, chunk counts, inspection controls, and a locked editing form](documentation/images/askme-knowledge-base.jpg)

</details>

### Verify legal citations

Select **Legal Verifier**, choose **View the brief** to review the provided sample, then select **Check Citations** to verify supported U.S. Reports citations against local metadata and, when configured, CourtListener. Citation verification does not use an AI model.

The current UI shows RAG citation analysis as **Coming soon**. The three-mode analysis API exists separately when enabled, but the browser does not expose it.

<details open>
<summary>Legal citation verifier</summary>

![Legal Citation Verifier showing sample brief controls, the citation-check button, a legal disclaimer, and the coming-soon RAG analysis panel](documentation/images/askme-legal-verifier.jpg)

</details>

The screenshots show the live application before submitting answer or citation-verification requests.

## Features and access

| Workflow | Capabilities | Requirements |
| --- | --- | --- |
| Model answers | Direct questions and bounded follow-up history. | An available answer provider: Ollama locally or configured Groq, OpenRouter, or Gemini. |
| RAG comparison | Retrieves ranked evidence from the General knowledge base and compares two independent answers. | Database, matching embeddings, and available answer provider. |
| Knowledge management | List, inspect, add, preview/import, delete, and re-embed documents. | Reads are public through the app; mutations require a signed admin session and request guards. URL import is restricted to the `general` base. |
| Citation verification | Extracts supported U.S. Reports citations from a PDF and checks case names, cited years, and available metadata. | `LEGAL_ENABLED=true`, legal database schema, and configured upload authorization. CourtListener lookup is optional. |
| Legal analysis API | Supports `llm`, `rag`, and `verified` modes. | Legal feature enabled, provider and corpus as applicable, authorized upload; not implemented in the current UI. |
| Auto Input | Sends three preset questions independently. | Vite development mode only. |

The general and legal knowledge bases share the `knowledge_bases`, `knowledge_documents`, and `knowledge_chunks` tables. Legal upload authorization uses `LEGAL_UPLOAD_MODE`: `sample`, `authenticated`, or `public`. Public mode applies to citation verification; the separate analysis endpoint does not allow public sample bypass.

## Technology stack

| Technology | Responsibility |
| --- | --- |
| React 19 and TypeScript | Browser UI, route selection, state, and response validation. |
| Vite | Frontend development server and production asset build. |
| Material UI | Selected legal and knowledge-page controls. |
| Node.js 22+ and Express 5 | Server runtime, HTTP API, validation, rate limiting, production serving, and service orchestration. |
| MySQL or MariaDB | Knowledge documents, embeddings, legal metadata, and CourtListener cache/quota state; strict SQL mode prevents silent value truncation. |
| Ollama | Optional local answers and embeddings. |
| Groq, OpenRouter, Gemini | Optional hosted answer providers; Gemini can also provide embeddings. |
| CourtListener | External U.S. citation lookup. |
| Zod and pdfjs-dist | Legal request/response validation and server-side PDF text extraction. |
| Biome and Node.js test runner | Linting and server/helper tests. |

## Architecture

```mermaid
flowchart LR
    Browser["React browser application"]
    Vite["Vite dev server"]
    Express["Express API"]
    AI["Ollama or hosted AI provider"]
    Embed["Ollama or Gemini embeddings"]
    DB["MySQL / MariaDB"]
    Court["CourtListener"]

    Browser -->|"JSON or multipart HTTP"| Vite
    Vite -->|"Development /api proxy"| Express
    Browser -->|"Production /askme/api requests"| Express
    Express --> AI
    Express --> Embed
    Express --> DB
    Express --> Court
```

In development, Vite serves the frontend at `127.0.0.1:5175` and proxies `/api` to Express. The current Vite target is port `3002`, while Express defaults to `3001`; align them before starting, as described in [local API and proxy configuration](documentation/installation-and-deployment.md#configure-the-local-environment).

In production, Vite builds assets under the `/askme/` base. Passenger or cPanel supplies the production port; `server/index.ts` serves `dist/` and mounts the API at both `/askme/api` and `/api` for hosting configurations that retain or strip the prefix.

### Frontend and backend responsibilities

| Browser application | Express API |
| --- | --- |
| Displays dashboard and application routes. | Validates question, history, origin, body size, and provider identifiers. |
| Discovers providers and capabilities. | Retrieves and ranks RAG chunks with bounded scans. |
| Holds recent conversation history in memory. | Manages knowledge documents and protects mutations using a signed HTTP-only session cookie. |
| Sends JSON or multipart requests and validates responses. | Extracts PDF text, classifies citation occurrences, and queries configured services. |
| Displays answers, sources, legal data, and safe errors. | Applies rate limits, timeouts, and concurrent-analysis limits; serves production assets and release metadata. |

### Answer request flow

```mermaid
sequenceDiagram
    participant UI as React UI
    participant API as Express API
    participant E as Embedding provider
    participant DB as Knowledge database
    participant M as Answer provider
    UI->>API: Question, provider, history, useKnowledge
    API->>API: Validate and authorize request
    opt useKnowledge is true
        API->>E: Embed question
        API->>DB: Retrieve and rank stored chunks
        DB-->>API: Matching evidence
    end
    alt Retrieval permits generation or RAG is off
        API->>M: Question, history, optional source context
        M-->>API: Answer
        API-->>UI: Answer and source metadata when applicable
    else Insufficient evidence or retrieval failure
        API-->>UI: Insufficient-evidence result or error
    end
```

The client derives API paths from Vite's `BASE_URL`. Vite proxies development traffic; production requests reach Express directly. For endpoint-level details, see the [API reference](documentation/api-reference.md).

## Routes

Paths below are relative to the application base. For example, the production direct-question page is `/askme/askme`.

| Route | Purpose |
| --- | --- |
| `/` | Application dashboard |
| `/askme` | Direct questions and follow-up conversation |
| `/askmerag` | Prepared-question RAG comparison |
| `/trigger` | Development-only preset-question demonstration |
| `/knowledge` | Knowledge-base management |
| `/legal` | Citation-verification interface |

Unknown routes are generally handled by React or the production Express SPA fallback.

## Repository structure

| Path | Purpose |
| --- | --- |
| `src/` | React application |
| `src/components/` | Page and navigation components |
| `src/ask/` | Answer request types and client helpers |
| `src/knowledge/` | Knowledge response types and path helpers |
| `src/legal/` | Legal API client and response schemas |
| `server/` | Express, providers, RAG, knowledge, and legal services |
| `server/legal/` | PDF, citation, metadata, CourtListener, and analysis implementation |
| `public/` | Static files, including the sample legal brief |
| `docs/` | Historical implementation plans and integration notes |
| [`documentation/`](documentation/) | Current developer documentation and screenshots |
| `scripts/` | Embedding, retrieval diagnostic, and evaluation scripts |
| `.github/workflows/` | Lint and production deployment workflows |
| `.github/deploy/` | Release, SSH deployment, and helper tests |
| `db/manual/` | Database migration/reference SQL |
| `dist/` | Generated production build; not edited manually |

## Quick start

### Prerequisites

- Node.js 22 and Corepack; deployment uses pnpm 12.16.1.
- Ollama for local answers or embeddings, or approved hosted-provider credentials and model names.
- MySQL or MariaDB for knowledge and legal features.
- CourtListener token for live citation lookup (optional).

### Run locally

1. Clone the project and install the locked dependencies.

   ```sh
   git clone https://github.com/doctorbronowski/askme.git
   cd askme
   corepack pnpm@12.16.1 install --frozen-lockfile
   ```

2. Copy `.env.example` to `.env.local` and set the development environment. Set `API_PORT=3002` to match the current Vite proxy; supply the applicable provider and database values. Never commit credentials.

3. If using Ollama, install the answer model and, for local RAG, the embedding model.

   ```sh
   ollama pull llama3.2
   ollama pull nomic-embed-text
   ```

   Ensure the local Ollama service is running (for example, `ollama serve` if it is not already running).

4. For knowledge and legal features, follow the [database preparation](documentation/installation-and-deployment.md#database-setup) and optional [Ollama setup](documentation/installation-and-deployment.md#ollama-setup) instructions before starting.

5. Start Vite and Express.

   ```sh
   corepack pnpm@12.16.1 dev
   ```

6. Open `http://127.0.0.1:5175/`. Confirm the API proxy works and provider metadata loads. See the [installation and deployment guide](documentation/installation-and-deployment.md) for detailed verification and production procedures.

## Developer workflows

| Command | Purpose |
| --- | --- |
| `pnpm dev` | Run Express and Vite concurrently. |
| `pnpm dev:client` | Start Vite only. |
| `pnpm dev:server` | Start Express only. |
| `pnpm db:migrate:knowledge` | Create or validate knowledge schema. |
| `pnpm db:migrate:legal` | Create or validate legal schema. |
| `pnpm db:seed:legal` | Validate or seed legal opinions once required artifacts are available. |
| `pnpm run lint` | Run Biome checks. |
| `pnpm test` | Run the server test suite. |
| `pnpm run build` | Run TypeScript builds and generate `dist/`. |

## Known limitations

- RAG requires a database and a usable Ollama or Gemini embedding provider. Stored embeddings must match the configured provider and 768 dimensions.
- Local Ollama answers and knowledge embeddings are restricted to loopback URLs.
- Production startup excludes the local Ollama provider and uses configured hosted providers.
- Legal features require explicit enablement; the three-mode analysis API is not exposed in the current browser UI.
- The legal seed workflow requires separately supplied manifest and source files. See [Seed legal opinions](documentation/installation-and-deployment.md#seed-legal-opinions-when-authorized).
- The production-oriented `.env.example` is a configuration reference, not a ready-to-run local environment.
- Historical plans under `docs/` may describe behavior that is not implemented. Use the current source and runtime configuration as the authority.
