# Family AI

A self-hostable chat app where a family and an AI agent share conversations, with safety for children enforced by the server.

> **Status:** early development (build step 0: foundations). Not ready for use.

## What works today

- Invite-only accounts: a parent invites each family member with a role, handle and display name
- Sign-in with passkeys (everyone) or emailed magic links (parents)
- The full database schema, as migrations
- HTTPS deployment with Docker Compose and Caddy

## Layout

```
apps/server      Hono API server, better-auth, Drizzle schema and migrations
apps/web         React + Vite web app (installable on iPhone in a later step)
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

### Checks

```sh
pnpm typecheck
pnpm test          # server tests need the dev Postgres running
```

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
