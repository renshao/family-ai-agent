/**
 * better-auth browser client. Talks to `/api/auth` on the same origin, with
 * the passkey and magic-link plugins enabled to match the server.
 */
import { passkeyClient } from "@better-auth/passkey/client";
import { magicLinkClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";

export const authClient = createAuthClient({
  basePath: "/api/auth",
  plugins: [passkeyClient(), magicLinkClient()],
});
