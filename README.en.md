# cs-chatbot

[日本語](./README.md) | **English**

A self-hosted customer support chatbot for **Japanese and English**. Embed it in your web app so signed-in users can ask questions about the documents you publish. The chat widget, admin dashboard, AI answers, and support email templates support both languages.

[Try the English demo](#try-the-english-demo) · [Live LLM evaluation](#live-llm-evaluation) · [Deploy](#deploy)

## What it does

- **Answer from published documents.** Import text, Markdown, Word, Excel, PDFs, and images, then choose when each version goes live. In the admin dashboard, inspect the document version and passages used in an answer.
- **Research public information when needed.** Configure preferred reference sites per bot. In live mode, the chatbot can consult relevant sites or use general web search when it needs more evidence.
- **Hand unresolved questions to a person.** Users can review a support request before sending it. Admins can review the conversation and track the request and its notification status.
- **Reuse a bot across host apps.** Each host app verifies its own signed-in users and relays requests from its server. Admins manage documents, installations, and conversation settings per bot.

## Try the English demo

Use Node.js 24.10 or later and [pnpm 12.27.0](https://pnpm.io/installation). Run these commands from the repository root.

```sh
pnpm install --frozen-lockfile
DEMO_LANGUAGE=en pnpm run demo
```

1. Open the host URL printed in the terminal. The default is `http://127.0.0.1:4100/`. Sign in with the demo password.
2. Select **Ask support** and send “When is my invoice due?” The published Aonami Delivery sample says payment is due on the 20th of the following month.
3. Open the admin URL printed in the terminal. The default is `http://127.0.0.1:4101/admin/`. Sign in with the admin password. Set **Language** to **English** if needed. Use **Test answers** to try the same question and inspect its sources.

The standard demo uses fictional data and simulated responses. It requires no AI API key. Both demo modes use an in-memory PGlite database and simulated queues. Stopping the demo clears the documents, conversations, and settings created during that run.

### Run with a live LLM

Set the API key for the provider you plan to use in a local `.env` file. See [the environment template](./.env.example). Start the live demo and choose the answer model under **Conversation settings**.

```sh
DEMO_LANGUAGE=en pnpm run demo:live
```

Answer models are available from OpenAI, Anthropic, and Google. General web search and OCR require `OPENAI_API_KEY` even if you choose another provider for answers. Live runs send published source material and conversation content to the configured providers and can incur API charges. Use sample data while trying the demo.

## Switch languages

Use **Language** at the top of the admin dashboard to switch its interface between Japanese and English. Configure the following settings separately for each bot under **Conversation settings**.

| Setting | Options |
| --- | --- |
| Chat display language | Japanese, English, or automatic. Automatic uses the host page's language, then the browser's preferred language. |
| Answer language | Japanese, English, or the language of the question. This also applies to **Test answers**. |
| Notification email language | Japanese or English for the template. The user's question and other submitted text retain their original language. |

For example, you can use the English admin dashboard while testing both Japanese and English answers on the same bot. Use live mode to test an English answer based on Japanese documents.

## Publish documents and check sources

Use the live demo for this walkthrough so the answer can draw on the file you import.

1. Open **Documents** → **File imports**. Try the [English pickup request sample](./tests/fixtures/en/pickup-requests.txt), then select **Start import**.
2. Once the import is ready for publication, review the file name and version and select **Publish document**.
3. In **Test answers**, ask when weekday pickup requests close. Expand **Sources used** and select **View cited section** to check the source and version.

| Format | Extensions | Per-file limit |
| --- | --- | --- |
| UTF-8 plain text | `.txt` | 256 KiB |
| UTF-8 Markdown | `.md` | 256 KiB |
| Word | `.docx` | 2 MiB |
| Excel | `.xlsx` | 2 MiB |
| PDF | `.pdf` | 2 MiB and 32 pages |
| PNG, JPEG, and WebP | `.png`, `.jpg`, `.jpeg`, `.webp` | 2 MiB each |

You can also publish text directly from the dashboard. For a replacement file, use **Import a new version**. The current version stays available for answers until the replacement is published. Previous answers retain the source and version recorded at the time of the answer.

## Live LLM evaluation

These reports document local runs against the live OpenAI API using fictional Japanese and English source documents. They include the questions, answers, citations, scoring criteria, and follow-up checks after fixes. Download and open the HTML reports in a browser to use their expandable records and filters.

| Report | What was tested |
| --- | --- |
| [Question wording variation](./outputs/en/question-wording-variation-2026-12-11.html) | Equivalent questions, ambiguous requests, and mixed-language input. The initial run had 100 overall passes out of 108. All 32 selected conversations passed after fixes. |
| [Hallucination resistance](./outputs/en/hallucination-resistance-2026-12-11.html) | Missing facts, conflicting documents, and unsupported premises. The final run passed all 15 cases in each language. |
| [Cross-industry generalization](./outputs/en/cross-industry-generalization-2026-12-11.html) | SaaS and hospitality scenarios. The first hospitality evaluation used a build tuned only on the SaaS scenarios. The report records the misses and subsequent retests. |

See [all nine reports](./outputs/en/) for file imports and AWS questions, dialogue handling, long conversations, repeatability, and tests with large sets of similar documents.

## Embed in a host app

1. Register the host origin in the bot's installation settings. Save the generated installation key on the host server.
2. Implement the same-origin `/support-api` relay. Verify the host login session and CSRF token on the server, derive a pseudonymous user ID, and use the installation key to call the chat API. See the [example host server](./examples/host.mjs).
3. Copy the embed snippet from the dashboard into a page available to signed-in users.

```html
<script src="https://chat.example.com/embed.js"
        data-bot="BOT_UUID"
        data-csrf="SESSION_CSRF_TOKEN"></script>
```

## Deploy

| Component | Implementation |
| --- | --- |
| Admin dashboard and embedded chat | Static Next.js build served through Cloudflare Pages |
| API, authentication, and data | Supabase Edge Functions, Auth, PostgreSQL, and private object storage |
| Background processing | Cloudflare Queues and Workers for answers, imports, and support email |
| Support email | Resend, with local Mailpit testing available |

1. Apply the [Supabase migrations](./supabase/migrations/) in filename order and deploy the `api` Edge Function using [the Supabase configuration](./supabase/config.toml).
2. Create the answer, import, and email queues and their dead-letter queues. Use the matching Worker configurations for [answers](./workers/answer/wrangler.toml), [imports](./workers/ingest/wrangler.toml), and [email](./workers/mail/wrangler.toml).
3. Set the public Supabase URL and publishable key for the frontend build. Run `pnpm run build` and deploy `out/` to Cloudflare Pages. Set provider API keys, service role credentials, and installation keys on the applicable server or Worker.
4. Invite admins through Supabase Auth, configure the allowed admin redirect URLs, and register the HTTPS origins of the host apps.

See the [Japanese deployment guide](./README.md#実サービスに接続するための設定) for the full environment variable list, queue settings, and redirect URL examples.

## Develop and test

```sh
pnpm run lint
pnpm run check
pnpm test
pnpm run build
```

[GitHub Actions](./.github/workflows/ci.yml) runs Oxlint, type checking, automated tests, the production build, a Chrome test for switching users, and builds for all three Workers. To run the browser test locally with Chrome installed, use `pnpm run test:c01-browser`.

For more detail, see the [system design](./システム設計書.md) and [acceptance test specification](./受け入れテスト仕様書.md), both in Japanese.


https://github.com/user-attachments/assets/1fea5cd2-4d53-4507-8083-8594edcb78ef


