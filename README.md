# Pact

Pact is a small Node.js app with a single HTML interface and Supabase authentication and data storage.

## Project locations

| Service | Project |
| --- | --- |
| GitHub | https://github.com/edenchen/pact |
| Live app | https://pact-six.vercel.app |
| Original app address | https://makepact.vercel.app |
| Vercel | https://vercel.com/eden-chen-personal/pact |
| Supabase | https://supabase.com/dashboard/project/ujjqzrzbrwzxscfxawjl |

The Supabase project is named `accountability`. Vercel belongs to the `Eden Chen Personal` workspace. It is separate from the company Vercel account.

Both app addresses are attached to the personal project and follow its production deployments.

## Local development

Use Node.js 24. Install dependencies, copy the example configuration if `.env` is missing, and fill in the Supabase URL and public anonymous key from the project dashboard.

```sh
npm ci
test -f .env || cp .env.example .env
npm run dev
```

Open http://localhost:3000. Existing `.env` files should be preserved. The app reads `.env` relative to `serve.mjs`, so moving the project folder does not change how configuration is loaded.

```sh
npm test
```

The tests use isolated placeholder configuration. They check app routes, public configuration, private file protection, and disabled reminders without writing to Supabase or sending email.

## Deployment

GitHub is the source repository. Automatic Vercel deployments are disconnected following the move to the personal account. Deploy with the Vercel CLI while signed into the account that owns `eden-chen-personal`.

```sh
vercel link --project pact --scope eden-chen-personal
vercel --prod --scope eden-chen-personal
```

Check the account with `vercel whoami` before linking. Preserve the existing project and environment variables. The ignored `.vercel/project.json` file records the local project link and must point to the personal workspace.

Production requires `SUPABASE_URL` and `SUPABASE_ANON_KEY`. The configuration endpoint returns only these public values. `.env` files and server source are not public assets.

Email reminders remain disabled unless `EMAILS_ENABLED` is explicitly set to `true`. Enabling reminders is a separate setup step requiring review of Resend configuration, admin access, and the checkin and cron secrets. The reminder URL defaults to the current personal deployment.

## Restoring connectivity

If the page loads but authentication or data requests fail, check whether Supabase is paused. Resume the existing `accountability` project and wait until it is healthy. Keep its existing schema and data.

Check `/api/config`, Supabase authentication, and the database API after restoration. A loading page alone does not establish that the database is working.
