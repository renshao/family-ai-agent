/**
 * Outgoing email (magic links). Uses SMTP when `SMTP_URL` is configured.
 *
 * Without SMTP, development prints emails to the console; production refuses
 * to send, because printing a sign-in link to server logs would let anyone
 * with log access sign in as that person.
 */
import nodemailer from "nodemailer";
import type { Config } from "../config.ts";

/**
 * Domain used for placeholder addresses of members without email (teens and
 * kids). `.invalid` is reserved by RFC 2606, so these can never receive mail.
 */
export const NO_EMAIL_DOMAIN = "no-email.invalid";

/** One email to send. */
export type Email = {
  /** Recipient address. */
  to: string;
  /** Subject line. */
  subject: string;
  /** Plain-text body. */
  text: string;
};

/** Sends emails. */
export type Mailer = {
  /**
   * Sends one email.
   *
   * @throws Error if the address is a placeholder, email is not configured in
   *   production, or the SMTP server rejects the message.
   */
  send(email: Email): Promise<void>;
};

/** Whether `address` is a placeholder that must never be emailed. */
export function isPlaceholderEmail(address: string): boolean {
  return address.toLowerCase().endsWith(`@${NO_EMAIL_DOMAIN}`);
}

/** Builds the mailer for the current configuration. */
export function createMailer(config: Config): Mailer {
  const from = config.MAIL_FROM ?? `${config.APP_NAME} <no-reply@${new URL(config.PUBLIC_URL).hostname}>`;
  const transport = config.SMTP_URL ? nodemailer.createTransport(config.SMTP_URL) : undefined;

  return {
    async send(email) {
      if (isPlaceholderEmail(email.to)) {
        throw new Error("Refusing to email a placeholder address.");
      }
      if (transport) {
        await transport.sendMail({ from, ...email });
        return;
      }
      if (config.NODE_ENV === "production") {
        throw new Error("Email is not configured (set SMTP_URL).");
      }
      // Development only: show the email so magic links can be tested locally.
      console.info(`\n[mail] To: ${email.to}\nSubject: ${email.subject}\n\n${email.text}\n`);
    },
  };
}
