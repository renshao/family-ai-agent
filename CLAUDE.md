# Family AI — Coding Guidelines for Claude

An open-source, self-hostable family chat app with an AI agent and enforced kid safety.
The full brief lives in `PLAN.md` (local only, not tracked in git). Read it before starting
a build step; it is the source of truth for architecture, data model, policy rules and build order.

## Git

- For now, commit directly to `main`. No feature branches or PRs until told otherwise.
- Keep commits small and scoped to one build step or concern, with a clear message.

## Documentation and readability (required)

Code is read far more than it is written, and this codebase handles children's safety.
A reviewer must be able to audit it without guessing.

### 1. Every model field has a comment

Every column in a Drizzle table, every field in a zod schema, and every property of a
shared TypeScript type/interface gets a doc comment saying **what it holds and why it exists**:
units, allowed values, nullability meaning, and any invariant. No exceptions, even for
"obvious" fields like `id` or `created_at`.

```ts
/** A chat message posted by a family member, the agent, or the system. */
export const messages = pgTable("messages", {
  /** UUIDv7 primary key; time-ordered, so it also sorts messages chronologically. */
  id: uuid("id").primaryKey().default(sql`uuidv7()`),

  /** Owning family. Present on every table so queries can always scope by family. */
  familyId: uuid("family_id").notNull().references(() => families.id),

  /**
   * IDs of the humans who were members of the conversation when this was sent.
   * Visibility rule: this message may enter the agent's context only if
   * `audience` contains every current member (`audience @> current_member_ids`).
   */
  audience: uuid("audience").array().notNull(),

  /** Moderation lifecycle: `pending` until checks pass, then `visible` or `blocked`. */
  status: messageStatus("status").notNull().default("pending"),
});
```

The same applies to zod schemas (use a comment above each field) and to enum values whose
meaning isn't self-evident.

### 2. Critical paths are commented step by step

The following areas must have comments explaining each step, the reason for it, and what
happens on failure:

- **Agent turn** — time gate → input moderation → context build → model/tool loop →
  output moderation → post → usage accounting.
- **Policy engine** — merging member policies, each merge rule, grants.
- **Hard floors** (PLAN.md §6.4) — every place a floor is enforced must say which floor and
  why it cannot be configured away.
- **Moderation** — especially fail-closed behaviour and distress escalation.
- **Visibility / audience checks** — anything deciding what the agent or a user may see.
- **Auth, invites, roles and permissions.**
- **Anything touching `family_id` scoping.**

Comment the *why*, not a restatement of the code. Good: `// Fail closed: a moderation
timeout must never let an unchecked reply reach a child.` Bad: `// call moderate()`.

### 3. General readability

- Every exported function, class, type and module gets a TSDoc comment: purpose, params,
  return value, and thrown errors or failure modes.
- Each file starts with a short comment describing its responsibility.
- Prefer clear, descriptive names over short ones; prefer plain, linear code over clever code.
- Keep functions small and single-purpose. If a function needs a long comment to explain
  *what* it does, split it.
- Name magic numbers as constants with a comment on their origin (e.g. a default from PLAN.md §6.5).
- Update comments when the code they describe changes; a stale comment is a bug.

## Safety rules for code changes

These mirror PLAN.md §2 and must never be weakened by a code change:

- The agent/model is untrusted. Safety checks live in the server, around the agent loop.
- Fail closed: if moderation errors or times out, block the content for teens and kids.
- Hard floors are enforced in code and re-checked at runtime regardless of stored policy.
- Any change to policy, models, prompts or moderation must pass the safety test suite.

## Stack conventions

- TypeScript everywhere, `strict` mode. pnpm workspace: `apps/web`, `apps/server`, `packages/shared`.
- zod schemas shared via `packages/shared`; validate all input at the server boundary.
- All primary keys are UUIDv7 (database default `uuidv7()`); every domain table has `family_id`.
  Only exception: `auth_verifications.id` is text, because better-auth derives it from the token.
- Tests with Vitest. New logic in the policy engine, moderation and agent loop needs tests.
- The server and `packages/shared` run as TypeScript directly under Node's type stripping (no build
  step). So: import local files with the `.ts` extension, and use only erasable syntax (no `enum`,
  `namespace` or constructor parameter properties). Model enums as `as const` tuples in `packages/shared`.
- `users` is also better-auth's user model. Accounts are created only by `redeemInvite()`; never
  enable a better-auth sign-up path.
- Schema changes: edit `apps/server/src/db/schema/`, run `db:generate`, and commit the new migration.
  Never edit a migration that has already been committed.

## Commands

pnpm 12 is installed at `~/Library/pnpm/bin/pnpm`. That directory is on the user's fish PATH but not
on zsh's, so in Claude's shell run `export PATH=$HOME/Library/pnpm/bin:$PATH` first (or use the full path).

`.env` holds local secrets (e.g. the OpenRouter API key) and is gitignored: never read it aloud,
print it, or commit it. Document new variables in `.env.example` with empty values.

```sh
docker compose -f compose.dev.yaml up -d   # dev Postgres 18 (required by server tests)
pnpm typecheck                             # all packages
pnpm test                                  # all packages
pnpm dev                                   # server :3000 + web :5173 (reads .env)
pnpm --filter @family-ai/server db:generate
pnpm --filter @family-ai/server bootstrap -- --family ... --timezone ... --handle ... --name ...
```
