# Self-Hosting Ayooda

Run Ayooda on your own infrastructure, backed by **your own** Firebase project and API keys.

> **What "self-hosting" means here.** Ayooda's database (Firestore), login (Firebase Auth), and file storage (Firebase Storage) are Google-managed services. Self-hosting means you run the **application** yourself (the web, api, scraper, and widget), pointed at **your own** Firebase project plus your own Pinecone, Gemini, and model-provider credentials. It is **not** a from-scratch, dependency-free deployment — a full de-Firebase build (Postgres, self-hosted auth, S3/MinIO, an OSS vector DB) is out of scope.

## Architecture

| App | Runtime | Role |
|-----|---------|------|
| **web** | Next.js (Node) | Dashboard + landing. Talks to the api; verifies sessions with Firebase Admin. |
| **api** | Bun / Hono | REST API: auth, workspaces, agents, knowledge, tools, workflows, chat, billing, channels. |
| **scraper** | Node + Puppeteer/Chromium | Crawls URLs / parses uploaded files → embeds → upserts to Pinecone. Triggered by the api. |
| **widget** | Static JS (Vite) | The embeddable `widget.js` visitors load on customer sites. |

**Data flow:** visitor → widget → api → (Firestore, Pinecone, AI Gateway or a configured OpenAI-compatible endpoint) → streamed reply. Operator → web → api. Knowledge: web/api → scraper → (Gemini embeddings, Pinecone).

Everything persistent lives in **your** Firebase project (Firestore) and **your** Pinecone index. No data flows to Ayooda.

## 1. What you need

- **A Firebase project** with:
  - **Firestore** in **Native mode**.
  - **Authentication** → enable **Google** and **Email/Password** providers.
  - **Storage** → a default bucket (`<project-id>.firebasestorage.app`).
  - A **service-account JSON** (Project settings → Service accounts → *Generate new private key*).
  - The **Web app config** (Project settings → your Web app → SDK setup) for the `NEXT_PUBLIC_FIREBASE_*` values.
- **A Pinecone index** — **768 dimensions, cosine** metric (must match the Gemini `gemini-embedding-001` @ 768 embedding size). Serverless is fine. Note its name.
- **A Vercel AI Gateway key** (`AI_GATEWAY_API_KEY`) — embeds knowledge and questions (`google/gemini-embedding-001`) and routes chat to all providers (Gemini, Claude, OpenAI). A workspace agent can bring its own Gateway key for chat; without the platform key, knowledge cannot be indexed or searched.
- **Optional:** Stripe (billing) and Langfuse (tracing). Ayooda runs without either.
- **Tooling:** Node 20+, [Bun](https://bun.sh) 1.3+, pnpm 10+, the Firebase CLI, and Chromium (for the scraper).

## 2. One-time backend setup

```bash
# From the repo root
npm i -g firebase-tools
firebase login
firebase use <your-firebase-project-id>

# Deploy security rules + indexes (uses this repo's firestore.rules + firestore.indexes.json)
firebase deploy --only firestore:rules,firestore:indexes
```

`firestore.indexes.json` provisions the composite and collection-group indexes the app needs (e.g. the `channels.id` collection-group index and the conversations composite). The Storage bucket is created automatically the first time a file is uploaded, or you can create it in the console.

## 3. Configuration

Copy each template and fill it in:

```bash
cp apps/api/.env.example      apps/api/.env
cp apps/web/.env.example      apps/web/.env
cp apps/scraper/.env.example  apps/scraper/.env
```

### api (`apps/api/.env`)

| Variable | What it is |
|---|---|
| `FIREBASE_PROJECT_ID` | Your Firebase project id. |
| `FIREBASE_SERVICE_ACCOUNT_KEY` | The service-account JSON, as a single-line string. |
| `FIREBASE_STORAGE_BUCKET` | `<project-id>.firebasestorage.app`. |
| `PINECONE_API_KEY` / `PINECONE_INDEX` | Your Pinecone key and the 768-dim/cosine index name. |
| `AI_GATEWAY_API_KEY` | Vercel AI Gateway key; embeds questions for knowledge search and routes chat to all providers. A workspace agent can bring its own Gateway key for chat. |
| `API_KEY_ENCRYPTION_SECRET` | Random 32+ char string. Encrypts BYO keys, tool secrets, and channel credentials (Telegram, email, Slack, Twilio) — **keep it stable**, rotating it invalidates stored secrets. |
| `PORT` | Listen port (default 8080). |
| `ALLOWED_ORIGINS` | Comma-separated web origins allowed by CORS (include your web URL). |
| `API_PUBLIC_URL` | Public HTTPS base of the api (used for Telegram, email, Slack, and Twilio webhook URLs). Twilio signature validation requires this to exactly match the externally visible scheme and host. |
| `WEB_PUBLIC_URL` | Base URL used in team-invite links and in the conversation link of inbox notifications. |
| `NOTIFICATION_EMAIL_API_KEY` / `NOTIFICATION_EMAIL_FROM` / `NOTIFICATION_EMAIL_PROVIDER` | Optional. A mail provider key and From address that every workspace can use to email inbox notifications (a customer handed to a person, a new ticket). The provider is `resend` (default) or `postmark`; for Postmark the key is the Server API token. Without them a workspace sends through its own email or Slack channel. See [inbox-notifications.md](inbox-notifications.md). |
| `WIDGET_BASE_URL` | Where `widget.js` is hosted (embed snippets point here). |
| `SCRAPER_JOB_URL` | Empty for local-subprocess ingestion; a Cloud Run Job run URL to use Cloud Run Jobs. See §5. |
| `STRIPE_*`, `BILLING_*` | *Optional.* Billing (see §7). For usage-based overage, also set `STRIPE_PRICE_OVERAGE` (the metered price printed by `setup-stripe.ts`) and `STRIPE_OVERAGE_METER_EVENT`. |
| `LANGFUSE_*` | *Optional.* Tracing. |
| `<PROVIDER>_OAUTH_CLIENT_ID` / `<PROVIDER>_OAUTH_CLIENT_SECRET` | *Optional.* Enables OAuth for Shopify, HubSpot, Zendesk, Notion, Linear, or Intercom. Register `https://<api-host>/connector-oauth/<provider>/callback` with the provider. Stripe continues to use a restricted key and Zapier uses its Catch Hook URL. |

### Custom model endpoints

An owner can open an agent's **Security** tab and configure a public HTTPS OpenAI-compatible base URL, model ID, and optional bearer API key. The endpoint must expose the standard `GET <base-url>/models` response and list the selected model. Ayooda uses that non-generative request for activation, encrypts the key with `API_KEY_ENCRYPTION_SECRET`, and then uses the custom endpoint instead of AI Gateway for that agent's chat, Copilot, scoring, and memory calls. Removing it restores the agent or platform Gateway key.

For SSRF protection, endpoint hostnames must resolve exclusively to public IP addresses and redirects are rejected. Private names and RFC 1918 addresses are therefore not accepted by the stock build, even when the Ayooda API is self-hosted; supporting a private inference network requires an explicit, deployment-specific trust policy.

### web (`apps/web/.env`)

All `NEXT_PUBLIC_*` are **build-time** — the web app must be rebuilt after any change.

| Variable | What it is |
|---|---|
| `NEXT_PUBLIC_FIREBASE_*` | Your Firebase Web app config (apiKey, authDomain, projectId, storageBucket, messagingSenderId, appId). |
| `NEXT_PUBLIC_API_URL` | Public base URL of the api. |
| `FIREBASE_SERVICE_ACCOUNT_KEY` | Server-side only (dashboard session verification via Firebase Admin). **Not** public. |

### scraper (`apps/scraper/.env`)

| Variable | What it is |
|---|---|
| `FIREBASE_PROJECT_ID` / `FIREBASE_SERVICE_ACCOUNT_KEY` / `FIREBASE_STORAGE_BUCKET` | Same Firebase project as the api. |
| `PINECONE_API_KEY` / `PINECONE_INDEX` | Same Pinecone index as the api. |
| `AI_GATEWAY_API_KEY` | The same Gateway key as the api; embeds the documents it indexes. |
| `PUPPETEER_EXECUTABLE_PATH` | Path to system Chromium (e.g. `/usr/bin/chromium`). |

Per-job variables (`WORKSPACE_ID`, `AGENT_ID`, `DOC_ID`, `DOC_TYPE`, `URL`, `STORAGE_PATH`, `PINECONE_NAMESPACE`) are injected by the api trigger — you never set them by hand.

## 4. Build & run the api and web

**Install + build shared:**

```bash
pnpm install
pnpm --filter @ayooda/shared build
```

**api** — the repo ships a container:

```bash
docker build -f apps/api/Dockerfile -t ayooda-api .
docker run -p 8080:8080 --env-file apps/api/.env ayooda-api
```

(Or run it directly: `cd apps/api && bun run src/index.ts`.) See §5 for the ingestion caveat that affects which of these you want.

**web** — Next.js. `NEXT_PUBLIC_*` must be present at build time:

```bash
pnpm --filter web build
pnpm --filter web start -p 3000
```

## 5. Scraper / knowledge ingestion

The api triggers ingestion in one of two modes:

- **Cloud Run Jobs** (`SCRAPER_JOB_URL` set): the api calls the Cloud Run Jobs API. Requires GCP and the scraper deployed as a Cloud Run Job (`apps/scraper/Dockerfile`). Choose this if you already run on GCP.
- **Local subprocess** (`SCRAPER_JOB_URL` empty): the api spawns the scraper's entry point as a child process. This needs the **scraper source, its dependencies, and Chromium** available in the **api's** runtime — so run the api from a **repo checkout** (`cd apps/api && bun run src/index.ts`) on a host with Chromium installed and `PUPPETEER_EXECUTABLE_PATH` set, **not** the slim `apps/api/Dockerfile` image (which contains only the api).

**Recommendation for a non-GCP self-host:** run the api from a repo checkout on a VM that also has Chromium, and leave `SCRAPER_JOB_URL` empty. Knowledge scraping and file ingestion then work via the local subprocess.

## 6. Widget & wiring

Build and host the widget, then make the URLs agree:

```bash
pnpm --filter widget build   # → apps/widget/dist/widget.js
```

Serve `widget.js` from any static host you control and set `WIDGET_BASE_URL` (api) to that origin — generated embed snippets will point there.

The cross-service URLs must line up:

| Variable | Set on | Points at |
|---|---|---|
| `NEXT_PUBLIC_API_URL` | web (build) | the api's public URL |
| `ALLOWED_ORIGINS` | api | the web's public origin(s) |
| `API_PUBLIC_URL` | api | the api's own public URL (channel webhooks, including signature-sensitive Twilio SMS) |
| `WEB_PUBLIC_URL` | api | the web's public URL (invite links) |
| `WIDGET_BASE_URL` | api | where `widget.js` is hosted |

Worked example: web at `https://app.acme.com`, api at `https://api.acme.com`, widget at `https://cdn.acme.com` →
`NEXT_PUBLIC_API_URL=https://api.acme.com`, `ALLOWED_ORIGINS=https://app.acme.com`, `API_PUBLIC_URL=https://api.acme.com`, `WEB_PUBLIC_URL=https://app.acme.com`, `WIDGET_BASE_URL=https://cdn.acme.com`.

## 7. Known limitations & workarounds

- **Billing gate.** With no Stripe configured, each workspace gets a 14-day Firestore trial and is then **gated on new conversations**. To run without billing, either configure Stripe (fill the `STRIPE_*`/`BILLING_*` block, register the webhook, run `apps/api/scripts/setup-stripe.ts`), or manually mark a workspace active in Firestore: set `workspaces/{id}.subscription` to `{ status: "active", tier: "max", currentPeriodEnd: <a far-future timestamp>, trialEndsAt: null, stripeCustomerId: null, stripeSubscriptionId: null }`. (`apps/api/scripts/backfill-trials.ts` can also refresh trials.) A first-class `BILLING_ENABLED` toggle is a future enhancement.
- **Scraper needs GCP or a repo-checkout host with Chromium** (see §5) — the slim api container alone cannot run local ingestion.
- **Web Firebase config is build-time** — switching Firebase projects or API URLs requires rebuilding the web app.
- **Multi-tenant by design.** Every user who signs up gets their own workspace; there is no single-tenant lock. For a private instance, restrict sign-ups at the Firebase Auth layer (e.g. an authorized-domain / allow-list, or disable public sign-up).

## 8. Verify it works

1. Open the web app and **sign up** (Google or email/password).
2. Complete **onboarding** — a default agent is created.
3. Add a **knowledge** URL or upload a file; confirm it reaches **indexed** (this exercises the scraper + Pinecone path).
4. Create the **web-widget** channel and open the embed snippet on a test page.
5. **Chat** through the widget and confirm you get an answer grounded in your knowledge base.
6. *(Optional)* Connect **Telegram** with a BotFather token and message the bot.
7. *(Optional)* Connect **Slack**, add the generated request URL to the app's Event Subscriptions, subscribe to `app_mention` and `message.im`, and test a DM plus a channel mention.
8. *(Optional)* Connect **SMS via Twilio**, copy the generated URL into the number's **A message comes in** webhook using HTTP POST, then test an inbound text, the automatic reply, human takeover silence, and an Inbox operator reply. Phase 1 handles text SMS; media-only MMS is ignored.

If ingestion never leaves `pending`/`processing`, re-check §5 (the scraper mode) and the Pinecone index dimension (768).
