import { describe, expect, it } from "vitest";
import {
  assertMailReady,
  invitationTtlHours,
  MailConfigError,
  smtpConfig,
} from "@/server/core/mail/config";
import { escapeHtml, staffInvitationEmail } from "@/server/core/mail/templates";
import {
  generateInvitationToken,
  hashInvitationToken,
} from "@/server/modules/employees/tokens";

const FROM = "Chronexa <no-reply@example.test>";

describe("SMTP configuration", () => {
  it("is disabled without SMTP_HOST", () => {
    expect(smtpConfig({})).toBeNull();
  });

  it("allows only loopback hosts outside production (no real email in development)", () => {
    expect(
      smtpConfig({
        SMTP_HOST: "127.0.0.1",
        SMTP_PORT: "1025",
        MAIL_FROM: FROM,
      }),
    ).toMatchObject({
      host: "127.0.0.1",
      port: 1025,
      secure: false,
      requireTls: false,
    });
    for (const NODE_ENV of ["development", "test", undefined]) {
      expect(() =>
        smtpConfig({ NODE_ENV, SMTP_HOST: "smtp.gmail.com", MAIL_FROM: FROM }),
      ).toThrow(MailConfigError);
    }
  });

  it("supports Gmail and Zoho style settings in production and requires TLS by default", () => {
    const gmail = smtpConfig({
      NODE_ENV: "production",
      SMTP_HOST: "smtp.gmail.com",
      SMTP_PORT: "465",
      SMTP_SECURE: "true",
      SMTP_USER: "sender@example.test",
      SMTP_PASSWORD: "app-password",
      MAIL_FROM: FROM,
    });
    expect(gmail).toMatchObject({ port: 465, secure: true, requireTls: true });
    const zoho = smtpConfig({
      NODE_ENV: "production",
      SMTP_HOST: "smtp.zoho.com",
      SMTP_PORT: "587",
      SMTP_USER: "sender@example.test",
      SMTP_PASSWORD: "x",
      MAIL_FROM: FROM,
    });
    expect(zoho).toMatchObject({ port: 587, secure: false, requireTls: true });
  });

  it("rejects incomplete credentials, bad ports and header injection in MAIL_FROM", () => {
    const base = { SMTP_HOST: "localhost", MAIL_FROM: FROM };
    expect(() => smtpConfig({ ...base, SMTP_USER: "u" })).toThrow(/SMTP_USER/);
    expect(() => smtpConfig({ ...base, SMTP_PORT: "70000" })).toThrow(
      /SMTP_PORT/,
    );
    expect(() => smtpConfig({ ...base, SMTP_SECURE: "yes" })).toThrow(
      /SMTP_SECURE/,
    );
    expect(() =>
      smtpConfig({ ...base, MAIL_FROM: "a@b.c\r\nBcc: x@y.z" }),
    ).toThrow(/MAIL_FROM/);
    expect(() => smtpConfig({ SMTP_HOST: "localhost" })).toThrow(/MAIL_FROM/);
  });

  it("production must have SMTP configured", () => {
    expect(() => assertMailReady({ NODE_ENV: "production" })).toThrow(
      /SMTP_HOST/,
    );
    expect(() =>
      assertMailReady({
        NODE_ENV: "production",
        SMTP_HOST: "smtp.zoho.com",
        MAIL_FROM: FROM,
      }),
    ).not.toThrow();
    expect(() => assertMailReady({})).not.toThrow();
  });

  it("invitation lifetime is 72 hours by default, 1-168 allowed", () => {
    expect(invitationTtlHours({})).toBe(72);
    expect(invitationTtlHours({ INVITATION_TTL_HOURS: "1" })).toBe(1);
    expect(invitationTtlHours({ INVITATION_TTL_HOURS: "168" })).toBe(168);
    for (const bad of ["0", "169", "2.5", "abc", "-1"]) {
      expect(() => invitationTtlHours({ INVITATION_TTL_HOURS: bad })).toThrow(
        MailConfigError,
      );
    }
  });
});

describe("templates", () => {
  it("escapes interpolated values and keeps the link in both parts", () => {
    const link = "http://localhost:3000/invite#token=abc";
    const m = staffInvitationEmail({
      to: "x@example.test",
      name: '<img src=x onerror="alert(1)">',
      link,
      expiresInHours: 72,
    });
    expect(m.html).not.toContain("<img");
    expect(m.html).toContain("&lt;img");
    expect(m.text).toContain(link);
    expect(m.html).toContain(escapeHtml(link));
    expect(m.text).toContain("72 hours");
  });
});

describe("invitation tokens", () => {
  it("are 256-bit base64url values stored as SHA-256 hex", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 50; i += 1) {
      const { token, hash } = generateInvitationToken();
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
      expect(hashInvitationToken(token)).toBe(hash);
      seen.add(token);
    }
    expect(seen.size).toBe(50);
  });
});
