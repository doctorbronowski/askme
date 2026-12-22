# API reference and integration guide

The Ask Me HTTP API provides model answers, retrieval-augmented generation (RAG), knowledge-base administration, and legal citation verification. Express validates and orchestrates each request. Provider credentials remain server-side; JSON is used for answers and knowledge operations, and multipart requests carry PDF uploads.

For a conceptual introduction, see the [project README](../README.md). For environment, database, and deployment setup, see the [installation and deployment guide](installation-and-deployment.md).

## Contents

- [Connection and conventions](#connection-and-conventions)
- [System endpoints](#system-endpoints)
- [Answer endpoint](#answer-endpoint)
- [Knowledge-base API](#knowledge-base-api)
- [Legal API](#legal-api)
- [Browser integration example](#browser-integration-example)
- [Status and error behavior](#status-and-error-behavior)
- [External integrations](#external-integrations)
- [Security and troubleshooting](#security-and-troubleshooting)

## Connection and conventions

### Base URLs

| Environment | API base URL |
| --- | --- |
| Local browser through Vite | `http://127.0.0.1:5175/api` |
| Local Express directly | `http://127.0.0.1:<API_PORT>/api` |
| Production | `https://<host>/askme/api` |

Express mounts the API at both `/askme/api` and `/api` in production to support hosts that retain or strip the application prefix. All endpoint paths in this guide use the development `/api` prefix. In production, use the configured application prefix.

For local development, the Vite proxy targets port `3002`, whereas the Express default is `3001`. Align the ports as described in [Configure the local environment](installation-and-deployment.md#configure-the-local-environment) before testing.

### Request headers and authorization

| Header | When used |
| --- | --- |
| `Content-Type: application/json` | JSON request bodies. |
| `X-Askme-Request: 1` | RAG answers and knowledge/legal read and write operations. |
| `Cookie: __knowledge_session=<value>` | Knowledge mutations and legal requests requiring the admin session. |
| `Origin` | A matching application origin where same-origin validation is required. |
| `Accept: application/json` | Expected response format for JSON integration calls. |

Knowledge mutations and legal routes may validate `Origin` or `Sec-Fetch-Site`. Browser code runs from the application origin; use the actual configured origin and preserve cookies where required. The application header is a request guard, not an authentication credential.

- Ordinary answer requests do not require a user account; production traffic can be rate-limited.
- Knowledge reads require the application header. Mutations also require `KNOWLEDGE_ADMIN_PASSWORD`, `KNOWLEDGE_ADMIN_SESSION_SECRET`, a valid signed session cookie, same-origin validation, and JSON where applicable.
- Legal routes require `LEGAL_ENABLED=true`, the application header, and upload authorization according to `LEGAL_UPLOAD_MODE`. See [Legal API](#legal-api).
- Hosted credentials are configured only on the server.

All responses are JSON unless a successful operation has no body, such as document deletion. Examples are representative payloads, not promises of particular generated answers, record counts, or provider availability. Endpoint-specific success codes appear where known; see [status and error behavior](#status-and-error-behavior) for shared errors.

### Run the cURL examples

Start a correctly configured local application, then initialize these shell variables before running the examples:

```sh
APP_ORIGIN='http://127.0.0.1:5175'
API_BASE="${APP_ORIGIN}/api"
```

Examples use the Vite proxy and an exact local origin. For a different environment, configure the appropriate base URL and application origin. Use a local, disposable database for knowledge mutations or re-embedding; do not run destructive examples against production data. Hosted answers, embeddings, and CourtListener requests can consume external quotas. Confirm the provider and model before making requests.

## System endpoints

| Endpoint | Access |
| --- | --- |
| [`GET /api/health`](#check-service-health) | Public |
| [`GET /api/providers`](#list-answer-providers) | Public |
| [`GET /api/capabilities`](#get-answer-capabilities) | Public |
| [`GET /api/release`](#get-release-identifier) | Public |

### Check service health

`GET /api/health`

Checks whether the local Ollama service or at least one configured hosted provider is available.

**Access:** Public.

**Request:** No parameters.

```sh
curl --fail-with-body "${API_BASE}/health"
```

**Response example:**

```json
{
  "status": "ok",
  "provider": "ollama",
  "model": "llama3.2"
}
```

**Status:** `200` when available, `503` when unavailable.

### List answer providers

`GET /api/providers`

Returns safe provider metadata. Provider keys and secrets are not returned.

**Access:** Public.

**Request:** No parameters.

```sh
curl --fail-with-body "${API_BASE}/providers"
```

**Response example:**

```json
{
  "providers": [
    {
      "id": "ollama",
      "name": "Ollama",
      "model": "llama3.2",
      "configured": true,
      "local": true
    }
  ]
}
```

`configured` means the server has the required key/model/free-tier settings, not that a live provider request is known to succeed.

### Get answer capabilities

`GET /api/capabilities`

Reports RAG availability and answer limits.

**Access:** Public.

**Request:** No parameters.

```sh
curl --fail-with-body "${API_BASE}/capabilities"
```

**Response example:**

```json
{
  "ragAvailable": true,
  "ragUnavailableReason": null,
  "embeddingProvider": "ollama",
  "answerLimits": {
    "maxQuestionChars": 500,
    "maxHistoryMessages": 10,
    "maxHistoryMessageChars": 4000
  }
}
```

**Status:** `200` or `500` if the capability check itself fails.

### Get release identifier

`GET /api/release`

Returns the deployment commit written by the release helper, or `null` outside a tagged release.

**Access:** Public.

**Request:** No parameters.

**Response example:**

```json
{
  "release": "0123456789abcdef0123456789abcdef01234567"
}
```

## Answer endpoint

| Endpoint | Access |
| --- | --- |
| [`POST /api/answer`](#generate-an-answer) | Public; RAG requires the application header and same-origin request |

### Generate an answer

`POST /api/answer`

Generates an answer from one provider. Set `useKnowledge: true` to enable retrieval.

**Access:** Public; RAG requires the application header and same-origin request.

**Request:** See request body below.

**JSON request fields:**

| Field | Type | Required | Validation |
| --- | --- | --- | --- |
| `question` | string | Yes | Trimmed, non-empty, no more than `RAG_MAX_QUESTION_CHARS` |
| `history` | array | No | At most `ANSWER_MAX_HISTORY_MESSAGES`; each message must be `user` or `assistant`, with content no longer than `ANSWER_MAX_HISTORY_MESSAGE_CHARS` |
| `provider` | string | No | Defaults to `ollama`; must be `ollama`, `groq`, `openrouter`, or `gemini` |
| `useKnowledge` | boolean | No | Enables RAG retrieval |

**Direct answer request:**

```sh
curl --fail-with-body \
  -H "Content-Type: application/json" \
  -d '{
    "question": "What is the capital of South Dakota?",
    "history": [],
    "provider": "ollama",
    "useKnowledge": false
  }' \
  "${API_BASE}/answer"
```

**Direct answer response example:**

```json
{
  "answer": "The capital of South Dakota is Pierre."
}
```

**RAG request:**

```sh
curl --fail-with-body \
  -H "Content-Type: application/json" \
  -H "X-Askme-Request: 1" \
  -H "Origin: ${APP_ORIGIN}" \
  -d '{
    "question": "How many vacation days does the employee receive?",
    "history": [],
    "provider": "ollama",
    "useKnowledge": true
  }' \
  "${API_BASE}/answer"
```

**RAG response example:**

```json
{
  "answer": "The retrieved policy states ...",
  "status": "answered",
  "sources": [
    {
      "id": "S1",
      "documentId": 12,
      "chunkId": 48,
      "title": "Employee Handbook",
      "sourceUrl": "https://example.com/handbook",
      "publishedAt": "2026-01-01",
      "excerpt": "Employees receive ...",
      "truncated": false
    }
  ]
}
```

When retrieval finds no evidence, the API can return `status: "insufficient"` with an answer and an empty `sources` array. Incomplete retrieval may return `incomplete: true` if `RAG_INCOMPLETE_POLICY=partial`.

RAG requests must originate from the application host and include the application header. A cross-site or direct request that fails the guard normally receives `403`. See [the browser integration example](#browser-integration-example).

## Knowledge-base API

Knowledge operations are mounted under `/api/knowledge`. Reads require the application header; mutations require an unlocked signed admin session, the application header, same-origin checks, and JSON when a body is present. Use a local disposable database to exercise write operations.

| Endpoint | Access |
| --- | --- |
| [`POST /api/knowledge/auth/unlock`](#unlock-knowledge-administration) | Configured admin password and session secret; application request guards |
| [`POST /api/knowledge/auth/lock`](#lock-knowledge-administration) | Knowledge session; application request guards |
| [`GET /api/knowledge/bases`](#list-knowledge-bases) | Application header |
| [`GET /api/knowledge/bases/:slug/documents`](#list-documents) | Application header |
| [`GET /api/knowledge/bases/:slug/documents/:id`](#inspect-a-document) | Application header |
| [`POST /api/knowledge/bases/:slug/documents`](#create-a-document) | Unlocked knowledge-admin session, application header, same-origin validation |
| [`POST /api/knowledge/bases/:slug/import-preview`](#preview-a-url-import) | Unlocked knowledge-admin session, application header, same-origin validation |
| [`POST /api/knowledge/bases/:slug/reembed`](#re-embed-a-knowledge-base) | Unlocked knowledge-admin session, application header, same-origin validation |
| [`DELETE /api/knowledge/bases/:slug/documents/:id`](#delete-a-document) | Unlocked knowledge-admin session, application header, same-origin validation |

### Unlock knowledge administration

`POST /api/knowledge/auth/unlock`

Creates the signed admin session using the configured knowledge-admin password.

**Access:** Configured admin password, session secret, and applicable request guards.

**Request:** JSON object containing `password` (string).

Keep credentials and cookies outside the repository. In a private shell directory, create a file named `unlock.json` before running the example. Use a protected file with the following shape and replace the placeholder locally:

```sh
umask 077
WORK_DIR=$(mktemp -d)
cd "$WORK_DIR"
```

```json
{ "password": "<admin-password>" }
```

```sh
COOKIE_JAR="$WORK_DIR/cookies.txt"

curl --fail-with-body \
  -H "Content-Type: application/json" \
  -H "X-Askme-Request: 1" \
  -H "Origin: ${APP_ORIGIN}" \
  -d @unlock.json \
  -c "$COOKIE_JAR" \
  "${API_BASE}/knowledge/auth/unlock"
```

**Response example:**

```json
{ "success": true }
```

The server sets `__knowledge_session` as an HTTP-only, strict-SameSite, signed cookie. Its lifetime is `KNOWLEDGE_ADMIN_SESSION_HOURS`. Do not log, publish, or commit the credential file or cookie jar. Remove them when no longer needed.

### Lock knowledge administration

`POST /api/knowledge/auth/lock`

Clears the session cookie.

**Access:** Knowledge session and applicable request guards.

**Request:** Send the current session and applicable headers; no request body is documented.

**Response:** The server clears the admin cookie. Run this example only after completing any authenticated operations below. See [shared errors](#status-and-error-behavior).

```sh
curl --fail-with-body \
  -X POST \
  -b "$COOKIE_JAR" \
  -c "$COOKIE_JAR" \
  -H "X-Askme-Request: 1" \
  -H "Origin: ${APP_ORIGIN}" \
  "${API_BASE}/knowledge/auth/lock"
```

### List knowledge bases

`GET /api/knowledge/bases`

Lists knowledge bases and limits.

**Access:** Application header.

**Request:** No parameters.

```sh
curl --fail-with-body \
  -H "X-Askme-Request: 1" \
  "${API_BASE}/knowledge/bases"
```

**Response example:**

```json
{
  "bases": [
    {
      "id": 1,
      "slug": "general",
      "name": "General knowledge base",
      "documentCount": 9,
      "limits": {
        "maxDocuments": 200,
        "maxChunksPerDocument": 80,
        "maxDocumentBytes": 100000
      },
      "urlImport": true
    }
  ]
}
```

### List documents

`GET /api/knowledge/bases/:slug/documents`

Lists one knowledge base with pagination.

**Access:** Application header.

**Request:** Path and query parameters below.

| Parameter | Location | Type | Required | Validation |
| --- | --- | --- | --- | --- |
| `slug` | path | string | Yes | Lowercase slug pattern |
| `page` | query | string | No | Positive integer, maximum `999999`; default `1` |

```sh
curl --fail-with-body \
  -H "X-Askme-Request: 1" \
  "${API_BASE}/knowledge/bases/general/documents?page=1"
```

**Response example:**

```json
{
  "documents": [
    {
      "id": 12,
      "title": "Employee Handbook",
      "sourceUrl": "https://example.com/handbook",
      "publishedAt": "2026-01-01",
      "chunkCount": 8
    }
  ],
  "page": 1,
  "pageSize": 10,
  "total": 1
}
```

### Inspect a document

`GET /api/knowledge/bases/:slug/documents/:id`

Returns document details if the document fits the base's configured inspection size.

**Access:** Application header.

**Request:** Path parameters: knowledge-base slug and document ID.

**Response example:**

```json
{
  "id": 12,
  "title": "Employee Handbook",
  "sourceUrl": "https://example.com/handbook",
  "publishedAt": "2026-01-01",
  "chunkCount": 8,
  "content": "Article text..."
}
```

### Create a document

`POST /api/knowledge/bases/:slug/documents`

Creates and embeds an article.

**Access:** Unlocked knowledge-admin session, application header, same-origin validation.

**Request:** Path parameter: slug. Supply the following JSON fields using the active admin cookie established in [Unlock knowledge administration](#unlock-knowledge-administration).

**JSON request fields:**

| Field | Type | Required | Validation |
| --- | --- | --- | --- |
| `title` | string | Yes | 1-255 characters |
| `content` | string | Yes | Non-empty and within the base byte limit |
| `sourceUrl` | string or null | No | HTTP/HTTPS without embedded credentials |
| `publishedAt` | string or null | No | `YYYY-MM-DD` |

```sh
curl --fail-with-body \
  -b "$COOKIE_JAR" \
  -H "Content-Type: application/json" \
  -H "X-Askme-Request: 1" \
  -H "Origin: ${APP_ORIGIN}" \
  -d '{
    "title": "Employee Handbook",
    "content": "Employees receive ...",
    "sourceUrl": "https://example.com/handbook",
    "publishedAt": "2026-01-01"
  }' \
  "${API_BASE}/knowledge/bases/general/documents"
```

**Response example:**

```json
{
  "id": 12,
  "chunkCount": 8
}
```

**Status:** `201 Created`.

### Preview a URL import

`POST /api/knowledge/bases/:slug/import-preview`

Preview an article import from a public HTTP/HTTPS URL. URL import is enabled only for the `general` base. Confirm you have permission to import the source before setting `permissionConfirmed` to `true`.

**Access:** Unlocked knowledge-admin session, application header, same-origin validation.

**Request:** Path parameter `slug` must be `general`. JSON body below.

**Request example:**

```json
{
  "url": "https://example.com/article",
  "permissionConfirmed": true
}
```

**Response:** The preview contains `title`, `content`, and `sourceUrl`. The importer rejects private or loopback target addresses, redirects beyond the configured limit, oversized responses, unsupported encodings/content types, and unreadable HTML.

### Re-embed a knowledge base

`POST /api/knowledge/bases/:slug/reembed`

Rebuilds document embeddings for a base.

**Access:** Unlocked knowledge-admin session, application header, same-origin validation.

**Request:** Path parameter: slug. JSON body below.

**Request example:**

```json
{
  "target": "gemini"
}
```

The allowed target values are `ollama` and `gemini`. Re-embedding can consume provider quota and replace stored embeddings; verify the provider and model before proceeding.

**Response:** A success-response schema is not documented here. Consult the server implementation before relying on response fields.

### Delete a document

`DELETE /api/knowledge/bases/:slug/documents/:id`

Deletes a document and its chunks through the database foreign key.

**Access:** Unlocked knowledge-admin session, application header, same-origin validation.

**Request:** Path parameters: slug and document ID.

**Response:** `204 No Content`; no response body.

### Legacy general-base routes

The following legacy GET paths resolve to the `general` base:

| Legacy path | Equivalent |
| --- | --- |
| `GET /api/knowledge/documents` | [List documents](#list-documents) with slug `general` |
| `GET /api/knowledge/documents/:id` | [Inspect a document](#inspect-a-document) with slug `general` |

## Legal API

Legal routes exist only if `LEGAL_ENABLED=true`. All require `X-Askme-Request: 1` and are subject to the server's same-origin checks where an origin is supplied. The API applies PDF size, page, occurrence, rate, and timeout limits.

| Upload mode | Citation verification |
| --- | --- |
| `sample` | Configured sample PDF authorized by SHA-256 digest. |
| `authenticated` | Authorized knowledge-admin session. |
| `public` | Public citation-verification uploads, within configured limits. |

The separate analysis endpoint does not allow public sample bypass. Verify the configured upload authorization before integrating with it. Do not submit confidential briefs to hosted providers or external services. Citation matching does not determine whether a case remains good law, and neither verification nor analysis constitutes legal advice.

| Endpoint | Access |
| --- | --- |
| [`GET /api/legal/citation-capabilities`](#get-citation-verification-capabilities) | Legal feature enabled; application header and applicable origin check |
| [`POST /api/legal/verify-citations`](#verify-citations-in-a-pdf) | Legal feature enabled; application header, origin checks, configured upload authorization |
| [`GET /api/legal/capabilities`](#get-legal-analysis-capabilities) | Legal feature enabled; application header and applicable origin check |
| [`POST /api/legal/analyze`](#analyze-a-brief) | Legal feature enabled; application header, origin checks, and authorized upload |

### Get citation-verification capabilities

`GET /api/legal/citation-capabilities`

Returns citation-verification upload and occurrence limits.

**Access:** Legal feature enabled; application header and applicable origin check.

**Request:** No parameters.

**Response example:**

```json
{
  "uploadBytes": 2097152,
  "maxPages": 10,
  "maxOccurrences": 50,
  "uploadMode": "sample"
}
```

### Verify citations in a PDF

`POST /api/legal/verify-citations`

Extracts supported U.S. Reports citations from a PDF and compares citation details with local metadata and optional CourtListener results. Citation verification does not use an AI answer model.

**Access:** Legal feature enabled; application header, origin checks, configured upload authorization.

**Request:** Multipart field `brief` containing one PDF. Run the following from the repository root in sample mode with the configured sample digest. For authenticated uploads, include the authorized session cookie.

```sh
curl --fail-with-body \
  -H "X-Askme-Request: 1" \
  -H "Origin: ${APP_ORIGIN}" \
  -F "brief=@public/sample_court_brief.pdf;type=application/pdf" \
  "${API_BASE}/legal/verify-citations"
```

**Response example (illustrative occurrence):**

```json
{
  "occurrences": [
    {
      "id": "p1-1",
      "citation": "384 U.S. 436",
      "page": 1,
      "caseName": "Miranda v. Arizona",
      "citedYear": 1966,
      "status": "match",
      "reason": null
    }
  ],
  "unsupportedCitations": []
}
```

The `status` values are `match`, `case_mismatch`, `year_mismatch`, `court_mismatch`, `not_found`, `unsupported`, or `unverified`.

### Get legal analysis capabilities

`GET /api/legal/capabilities`

Reports the configured legal analysis resources.

**Access:** Legal feature enabled; application header and applicable origin check.

**Request:** No parameters.

**Response:** Legal corpus, available opinions, upload limits, and CourtListener status.

### Analyze a brief

`POST /api/legal/analyze`

Runs a three-mode legal analysis over a PDF:

**Access:** Legal feature enabled; application header, origin checks, and authorized upload.

**Request:** Multipart fields listed below. Use an authorized admin session and a brief that you are permitted to process. The example assumes `COOKIE_JAR` points to the private cookie jar from the unlock procedure and `brief.pdf` is in the current directory.

| Mode | Behavior |
| --- | --- |
| `llm` | Model-only claim assessment; no evidence passages |
| `rag` | Retrieves selected legal opinions and assesses claims with their excerpts |
| `verified` | Uses local opinions and CourtListener identity checks |

The multipart fields are:

- `brief`: PDF file
- `mode`: `llm`, `rag`, or `verified`
- `provider`: configured provider ID
- `opinionIds`: JSON array of one or two legal-opinion IDs for `rag` and `verified`

```sh
curl --fail-with-body \
  -H "X-Askme-Request: 1" \
  -H "Origin: ${APP_ORIGIN}" \
  -b "$COOKIE_JAR" \
  -F "brief=@brief.pdf;type=application/pdf" \
  -F "mode=llm" \
  -F "provider=ollama" \
  "${API_BASE}/legal/analyze"
```

**Response:** Contains the mode, provider, occurrence-level identity/retrieval states, claim status, assessment explanation, evidence, and unsupported citations. The current browser UI does not call this endpoint.

## Browser integration example

Use the Vite application's own base path rather than hard-coding `/api` in browser code. This supports both the local root and the production `/askme/` base.

The following example is for a Vite client running locally with Ollama and an available knowledge base. For production, discover a configured hosted provider through [List answer providers](#list-answer-providers) and check [answer capabilities](#get-answer-capabilities) before requesting RAG.

```js
const apiBase = `${import.meta.env.BASE_URL}api`;

const response = await fetch(`${apiBase}/answer`, {
  method: "POST",
  credentials: "same-origin",
  headers: {
    "Content-Type": "application/json",
    "X-Askme-Request": "1",
  },
  body: JSON.stringify({
    question: "How many vacation days does the employee receive?",
    history: [],
    provider: "ollama",
    useKnowledge: true,
  }),
});

const body = await response.json();
if (!response.ok) {
  throw new Error(body.error ?? "Request failed.");
}

console.log(body.answer, body.status, body.sources);
```

This uses the actual browser origin, a same-origin cookie policy, and the application header. Do not expose provider credentials or admin secrets in Vite client variables.

## Status and error behavior

| Status | Typical meaning |
| --- | --- |
| `400` | Invalid JSON, question, history, provider, body field, page, slug, ID, or multipart field |
| `401` | Knowledge or legal session is not unlocked |
| `403` | Missing application header, cross-site request, origin mismatch, or upload not permitted |
| `404` | Article or knowledge base not found, or legal routes disabled |
| `413` | Request or article/PDF size limit exceeded |
| `415` | Unsupported content type or article encoding |
| `422` | Imported article could not be extracted |
| `429` | Answer or legal rate limit reached |
| `500` | Internal capability-check failure or unexpected server error |
| `503` | Provider, database, embedding, or legal service unavailable |
| `504` | Retrieval, answer generation, PDF parsing, or legal analysis deadline exceeded |

Error responses use a JSON `error` field. Legal and RAG endpoints may include stable machine-readable fields such as `code`, `reason`, or `retrievalStatus`.

```json
{
  "error": "Question is required."
}
```

Do not depend on provider-specific text as a public contract; it may change. For integration logic, prefer HTTP status and documented fields.

## External integrations

| Integration | Data sent | Restriction |
| --- | --- | --- |
| Ollama | Question, history, optional source text | RAG URLs must resolve to loopback |
| Groq | Question, history, optional source text | API key, model, and free-tier confirmation required |
| OpenRouter | Question, history, optional source text | API key and approved free-model configuration required |
| Gemini | Question, history, optional source text, and article/query embeddings | API key and model/free-tier settings required |
| CourtListener | Canonical citation text | Token and outbound request/quota limits apply |
| Imported articles | URL and response content | Public HTTP/HTTPS targets only; private network targets are blocked |

## Security and troubleshooting

- Keep API keys in server-side environment variables and never prefix them with `VITE_`.
- Never log full credentials or provider request bodies.
- Treat retrieved articles and legal opinions as untrusted prompt data.
- Validate uploaded PDFs and source URLs; the server enforces size, page, timeout, and private-network rules.
- A `403` on RAG or knowledge routes usually means an application header, Origin, Sec-Fetch-Site, or cookie check failed.
- A `429` may come from the answer or legal rate limiter or from an external provider.
- A `503` can indicate an unconfigured provider, unavailable embedding service, or database failure.
- A `504` is a time-budget failure; retry with a shorter question or brief and verify provider and database health.
