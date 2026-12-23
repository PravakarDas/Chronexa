// Email templates. Plain, brand-neutral black and white. Every interpolated
// value is HTML-escaped. Links carry their secret in the URL fragment, which
// browsers never send to a server (no access-log or Referer exposure).
import type { MailMessage } from "./send";

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** The public application URL (BETTER_AUTH_URL), without a trailing slash. */
export function appBaseUrl(
  env: Record<string, string | undefined> = process.env,
): string {
  const base = env.BETTER_AUTH_URL?.trim();
  if (!base) throw new Error("BETTER_AUTH_URL must be set to send links.");
  return base.replace(/\/+$/, "");
}

/** `${base}${path}#token=…`: the token never reaches a server log. */
export function fragmentLink(path: string, token: string): string {
  return `${appBaseUrl()}${path}#token=${encodeURIComponent(token)}`;
}

function layout(
  title: string,
  paragraphs: string[],
  link: string,
  cta: string,
) {
  const body = paragraphs
    .map((p) => `<p style="margin:0 0 16px">${p}</p>`)
    .join("");
  return `<!doctype html><html><body style="margin:0;padding:24px;background:#ffffff;color:#0a0a0a;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:14px;line-height:1.5">
<div style="max-width:520px;margin:0 auto">
<h1 style="font-size:18px;margin:0 0 16px">${escapeHtml(title)}</h1>
${body}
<p style="margin:24px 0"><a href="${escapeHtml(link)}" style="display:inline-block;background:#0a0a0a;color:#ffffff;text-decoration:none;padding:10px 16px;border-radius:6px">${escapeHtml(cta)}</a></p>
<p style="margin:0 0 16px;color:#525252;font-size:12px">If the button does not work, copy this address into your browser:<br><span style="word-break:break-all">${escapeHtml(link)}</span></p>
<p style="margin:0;color:#525252;font-size:12px">Chronexa</p>
</div></body></html>`;
}

export function staffInvitationEmail(input: {
  to: string;
  name: string;
  link: string;
  expiresInHours: number;
}): MailMessage {
  const hours = `${input.expiresInHours} hour${input.expiresInHours === 1 ? "" : "s"}`;
  const subject = "Your Chronexa account invitation";
  const text = [
    `Hello ${input.name},`,
    "",
    "An administrator has created a Chronexa account for you. Open the link below to choose your password and activate it.",
    "",
    input.link,
    "",
    `The link works once and expires in ${hours}. If it has expired, ask your administrator to send a new invitation.`,
    "If you were not expecting this email, you can ignore it.",
  ].join("\n");
  const html = layout(
    "Your Chronexa account invitation",
    [
      `Hello ${escapeHtml(input.name)},`,
      "An administrator has created a Chronexa account for you. Choose your password to activate it.",
      `The link works once and expires in ${escapeHtml(hours)}. If it has expired, ask your administrator to send a new invitation. If you were not expecting this email, you can ignore it.`,
    ],
    input.link,
    "Set your password",
  );
  return { to: input.to, subject, text, html };
}

/**
 * Tells a client contact that their portal is available. An announcement
 * only: it never holds a token, a password or project information.
 */
export function portalActivationEmail(input: {
  to: string;
  clientName: string;
  portalUrl: string;
}): MailMessage {
  const subject = "Your Chronexa Client Portal is now available";
  const how =
    "To sign in, open the portal and enter this email address. We will email you a login link; there is no password.";
  const text = [
    "Hello,",
    "",
    `Client portal access has been enabled for ${input.clientName}.`,
    "",
    input.portalUrl,
    "",
    how,
    "If you were not expecting this email, you can ignore it.",
  ].join("\n");
  const html = layout(
    subject,
    [
      "Hello,",
      `Client portal access has been enabled for <strong>${escapeHtml(input.clientName)}</strong>.`,
      `${how} If you were not expecting this email, you can ignore it.`,
    ],
    input.portalUrl,
    "Open the client portal",
  );
  return { to: input.to, subject, text, html };
}

/** The portal magic link. Names no client, project or staff member. */
export function portalLoginEmail(input: {
  to: string;
  link: string;
  expiresInMinutes: number;
}): MailMessage {
  const subject = "Your Chronexa Client Portal login link";
  const intro = "Use the link below to sign in to the Chronexa Client Portal.";
  const rules = `The link works once and expires in ${input.expiresInMinutes} minutes. If you did not ask for it, you can ignore this email; nobody can sign in without the link.`;
  return {
    to: input.to,
    subject,
    text: ["Hello,", "", intro, "", input.link, "", rules].join("\n"),
    html: layout(subject, ["Hello,", intro, rules], input.link, "Sign in"),
  };
}

export function passwordResetEmail(input: {
  to: string;
  name: string;
  link: string;
  expiresInMinutes: number;
}): MailMessage {
  const subject = "Reset your Chronexa password";
  const text = [
    `Hello ${input.name},`,
    "",
    "We received a request to reset your Chronexa password. Open the link below to choose a new one.",
    "",
    input.link,
    "",
    `The link works once and expires in ${input.expiresInMinutes} minutes. Resetting your password signs you out everywhere.`,
    "If you did not ask for this, you can ignore this email; your password stays the same.",
  ].join("\n");
  const html = layout(
    "Reset your Chronexa password",
    [
      `Hello ${escapeHtml(input.name)},`,
      "We received a request to reset your Chronexa password.",
      `The link works once and expires in ${input.expiresInMinutes} minutes. Resetting your password signs you out everywhere. If you did not ask for this, you can ignore this email.`,
    ],
    input.link,
    "Choose a new password",
  );
  return { to: input.to, subject, text, html };
}
