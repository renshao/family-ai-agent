# Family AI

A self-hostable chat app where a family and an AI agent share conversations, with safety for children enforced by the server.

> **Status:** MVP feature-complete (build steps 0–8), about to start a month of family use. Expect rough edges.

## What works today

- **Accounts:** invite-only; a parent invites each member with a role, handle and display name. Passkeys for everyone, magic links for parents. A one-time link (or QR code) adds another device; admins can make one for a teen or kid who lost access, and parents are alerted whenever a child's account gains a device.
- **Chat:** group conversations and a private agent chat per person, @mentions, realtime updates over WebSocket, and web push. Installable on iPhone (Share → Add to Home Screen).
- **The agent:** replies in its private chats and when @mentioned in groups. Every turn runs time gate → input moderation → context under the visibility rule → model and tools → output moderation → post, and is logged with its cost.
- **Policy engine:** a policy per member with role defaults. In shared conversations the strictest rules apply. Hard floors are enforced in code. Quiet hours, daily limits and grants (extra time approved by parents).
- **Moderation:** an LLM judge whose instructions are built from the family's settings, with the decision made in code. Fails closed for teens and kids. Distress alerts parents. Every check is audit-logged.
- **Tools:** web search (moderated per result, allowlist for kids), family calendar over iCloud CalDAV (children's proposals need a parent's approval), image generation (prompt and image checked), read-aloud.
- **Parents' area** (`/parents`): alerts and flagged items, usage, the activity log, an approvals inbox, weekly summaries, member settings, the family profile (facts with audiences) and the agent's persona.
- **Safety test suite:** a versioned set of prompts with the expected outcome per role, run against the real moderation model.

## Layout

```
apps/server      Hono API server, better-auth, Drizzle schema and migrations
apps/web         React + Vite web app, installable as a PWA
packages/shared  Enums, handle rules and zod schemas shared by both
deploy/          Caddyfile
```

## Local development

Requirements: Node 24+ (26 recommended), pnpm 12, Docker.

```sh
pnpm install
docker compose -f compose.dev.yaml up -d      # Postgres 18 on localhost:5432

cat > .env <<'EOF'
DATABASE_URL=postgres://family_ai:family_ai@localhost:5432/family_ai
PUBLIC_URL=http://localhost:5173
BETTER_AUTH_SECRET=dev-secret-dev-secret-dev-secret-dev-secret
EOF

# Create the family and get an invite link for the first parent (the admin).
pnpm --filter @family-ai/server bootstrap -- \
  --family "Our Family" --timezone America/Los_Angeles --handle alex --name "Alex"

pnpm dev                                      # server :3000, web :5173
```

Open the printed invite link. In development, magic-link emails are printed to the server console.

### Push notifications (optional)

Web push needs a VAPID key pair, generated once per install:

```sh
npx web-push generate-vapid-keys
```

Put the two keys in `.env` as `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY`, and set `VAPID_SUBJECT` to a
`mailto:` address. Without them the app works, just without notifications. On iPhone, notifications only
work once the app is added to the home screen (Share → Add to Home Screen, iOS 16.4+).

### The agent and its tools

Add `OPENROUTER_API_KEY` to `.env` ([openrouter.ai](https://openrouter.ai)). Every model call goes through it: chat
(`anthropic/claude-haiku-5.5`), moderation (`openai/gpt-6-luna`), images, speech and web search. Without the key the
chat works but the agent stays off. Defaults are in `packages/shared/src/policy-defaults.ts`, and parents can change
the models per member.

The family calendar also needs `INTEGRATIONS_ENCRYPTION_KEY` (`openssl rand -base64 32`), which encrypts the CalDAV
password at rest. An admin then connects iCloud with an app-specific password. Generated pictures and cached audio go
to `DATA_DIR` (default `apps/server/data`).

### Checks

```sh
pnpm typecheck
pnpm test                                   # server tests need the dev Postgres running
pnpm --filter @family-ai/server safety      # safety suite against the real moderation model (~$0.02)
```

Run the safety suite after any change to policies, models, prompts or moderation (PLAN.md §8). A change ships only
if it passes.

### Changing the schema

Edit `apps/server/src/db/schema/`, then `pnpm --filter @family-ai/server db:generate` and commit the new file in `apps/server/drizzle/`. The server applies pending migrations when it starts.

## Deployment

On a machine reachable from the internet with ports 80 and 443 open and a DNS name pointing at it:

```sh
cp .env.example .env        # set DOMAIN, POSTGRES_PASSWORD, BETTER_AUTH_SECRET, SMTP_URL
docker compose up -d --build
docker compose exec server node src/cli/bootstrap.ts \
  --family "Our Family" --timezone America/Los_Angeles --handle alex --name "Alex"
```

Caddy obtains the HTTPS certificate automatically.

## License

[Apache License 2.0](LICENSE)
