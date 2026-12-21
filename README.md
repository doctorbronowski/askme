# Ask Me

Ask Me is a demonstration application for exploring AI-powered question
answering, retrieval-augmented generation (RAG), and legal citation
verification.

## Features

- **Ask a question:** Have a conversation with a selected AI provider, including
  follow-up questions.
- **Compare answers with RAG:** Compare responses to prepared questions with
  and without information retrieved from the knowledge base. RAG responses
  can include the sources used to answer.
- **Manage knowledge:** Browse and inspect articles in general and legal
  knowledge bases. Authorized users can add, delete, and re-embed articles,
  including reviewing an article imported from a URL before saving it.
- **Verify legal citations:** Check supported U.S. Reports citations in a
  sample brief against CourtListener. The verifier can identify potential
  mismatches in citation details; its RAG citation analysis is not yet
  available.

## AI providers and data

Ask Me supports hosted AI providers including Groq, OpenRouter, and Gemini;
availability depends on the provider and model. Knowledge retrieval uses
stored article embeddings, which can be generated with Gemini.

When a hosted AI provider is selected, questions and conversation context are
sent to that provider. RAG requests may also send matching article excerpts.
Embedding providers may receive article or query text, and citation
verification sends citation strings to CourtListener. Consider the sensitivity
of information before submitting it or adding it to a knowledge base, and
review the applicable providers' terms and policies.

## Technology

- **Frontend:** React, TypeScript, Vite, and Material UI
- **Backend:** Node.js, Express, and TypeScript
- **Data:** MySQL or MariaDB for knowledge and legal data
- **Quality:** Biome, the Node.js test runner, and TypeScript

## Limitations

AI-generated answers can be incomplete or incorrect. Check sources and verify
important information independently.

The legal citation verifier is a software demonstration, not legal advice. It
does not assess legal arguments or determine whether a case remains good law.
An unverified citation is not necessarily invalid.
