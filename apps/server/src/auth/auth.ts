/**
 * Authentication with better-auth: passkeys for everyone, email magic links
 * as a fallback for parents, and invite-only account creation.
 *
 * Security posture, enforced here:
 * - No password sign-in, and no self-service sign-up of any kind. Accounts
 *   are created only by redeeming an invite (`invite-plugin.ts`).
 * - Suspended members cannot get a session, whichever sign-in method they use.
 * - Endpoints that would let a member change their own identity are disabled.
 */
import { passkey } from "@better-auth/passkey";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { magicLink } from "better-auth/plugins";
import { eq } from "drizzle-orm";
import type { Config } from "../config.ts";
import type { Database } from "../db/client.ts";
import {
  authAccounts,
  authPasskeys,
  authSessions,
  authVerifications,
  users,
} from "../db/schema/index.ts";
import { isPlaceholderEmail, type Mailer } from "../mail/mailer.ts";
import type { DeviceAddedNotifier } from "../devices/notify.ts";
import { deviceLinkPlugin } from "./device-link-plugin.ts";
import { inviteSignupPlugin } from "./invite-plugin.ts";

/** How long a magic link stays valid, in seconds. */
const MAGIC_LINK_TTL_SECONDS = 10 * 60;

/**
 * better-auth endpoints we switch off. Each would let a member change who they
 * are, which in this app is a parent's decision (e.g. parents set kids'
 * handles and names), or would delete data the parent audit log relies on.
 */
const DISABLED_AUTH_PATHS = [
  "/update-user",
  "/change-email",
  "/delete-user",
  "/sign-up/email",
  "/sign-in/email",
];

/**
 * Builds the better-auth instance.
 *
 * @param db Database handle; better-auth reads and writes the auth tables through it.
 * @param config Server configuration (origin, secret, app name).
 * @param mailer Sends magic-link emails.
 * @param options.onDeviceLinkRedeemed Announces a device signed in with a device
 *   link (`devices/notify.ts`). Optional so tests that don't use device links
 *   can leave it out; the server always passes it.
 */
export function createAuth(
  db: Database,
  config: Config,
  mailer: Mailer,
  options: { onDeviceLinkRedeemed?: DeviceAddedNotifier } = {},
) {
  const publicUrl = new URL(config.PUBLIC_URL);

  return betterAuth({
    appName: config.APP_NAME,
    baseURL: config.PUBLIC_URL,
    basePath: "/api/auth",
    secret: config.BETTER_AUTH_SECRET,
    // Requests must come from our own origin (CSRF protection).
    trustedOrigins: [config.PUBLIC_URL],

    database: drizzleAdapter(db, {
      provider: "pg",
      // Keys are the model names below, values are our Drizzle tables.
      schema: {
        users,
        auth_sessions: authSessions,
        auth_accounts: authAccounts,
        auth_verifications: authVerifications,
        auth_passkeys: authPasskeys,
      },
    }),

    advanced: {
      // Let Postgres generate ids (uuidv7() column defaults) for every auth table.
      database: { generateId: false },
      // Secure cookies whenever we're served over HTTPS (always, in production).
      useSecureCookies: publicUrl.protocol === "https:",
    },

    // Our `users` table doubles as better-auth's user model.
    user: {
      modelName: "users",
      fields: { name: "displayName", image: "avatarUrl" },
      // Required family columns, declared so better-auth's schema check knows
      // them. `input: false` means no client request can ever set them; only
      // redeemInvite() writes them.
      additionalFields: {
        familyId: { type: "string", required: true, input: false },
        handle: { type: "string", required: true, input: false },
        role: { type: "string", required: true, input: false },
      },
      // Defense in depth: refuse to create a user through ANY better-auth flow.
      // Accounts are created only by redeemInvite(), which inserts directly.
      validateUserInfo: async ({ source }) => {
        if (source.action === "create-user") {
          return { error: "invite_only", message: "Joining requires an invite from a parent." };
        }
      },
    },
    session: { modelName: "auth_sessions" },
    account: { modelName: "auth_accounts" },
    verification: { modelName: "auth_verifications" },

    emailAndPassword: { enabled: false },
    disabledPaths: DISABLED_AUTH_PATHS,

    databaseHooks: {
      session: {
        create: {
          // Every sign-in path (passkey, magic link, invite) creates a session,
          // so checking here blocks suspended members everywhere at once.
          before: async (session) => {
            const [member] = await db
              .select({ status: users.status })
              .from(users)
              .where(eq(users.id, session.userId))
              .limit(1);
            return member?.status === "active";
          },
        },
      },
    },

    plugins: [
      passkey({
        rpID: publicUrl.hostname,
        rpName: config.APP_NAME,
        origin: config.PUBLIC_URL,
        schema: {
          passkey: { modelName: "auth_passkeys", fields: { credentialID: "credentialId" } },
        },
      }),
      magicLink({
        expiresIn: MAGIC_LINK_TTL_SECONDS,
        // Magic links sign existing members in; they never create accounts.
        disableSignUp: true,
        storeToken: "hashed",
        sendMagicLink: async ({ email, url }) => {
          // Teens and kids have placeholder addresses and sign in by passkey only.
          if (isPlaceholderEmail(email)) return;
          await mailer.send({
            to: email,
            subject: `Sign in to ${config.APP_NAME}`,
            text: `Tap this link to sign in. It expires in ${MAGIC_LINK_TTL_SECONDS / 60} minutes.\n\n${url}\n\nIf you didn't ask to sign in, you can ignore this email.`,
          });
        },
      }),
      inviteSignupPlugin(db),
      // One-time links that sign an existing member in on another device.
      deviceLinkPlugin(db, options.onDeviceLinkRedeemed),
    ],
  });
}

/** The configured better-auth instance. */
export type Auth = ReturnType<typeof createAuth>;
