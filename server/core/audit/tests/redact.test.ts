import { describe, expect, it } from "vitest";
import { REDACTED, redact } from "@/server/core/audit/redact";

describe("audit redaction", () => {
  it("redacts secret properties at any depth, case-insensitively", () => {
    const out = redact({
      name: "Role",
      Password: "x",
      nested: { access_token: "t", list: [{ apiKey: "k", ok: 1 }] },
    });
    expect(out).toEqual({
      name: "Role",
      Password: REDACTED,
      nested: { access_token: REDACTED, list: [{ apiKey: REDACTED, ok: 1 }] },
    });
  });

  it("keeps ordinary keys such as role keys and permission keys", () => {
    expect(redact({ key: "admin", permissionKey: "roles.view" })).toEqual({
      key: "admin",
      permissionKey: "roles.view",
    });
  });

  it("redacts invitation and reset token fields", () => {
    expect(
      redact({
        tokenHash: "h",
        invitation_token: "t",
        resetToken: "r",
        invitationId: "id",
      }),
    ).toEqual({
      tokenHash: REDACTED,
      invitation_token: REDACTED,
      resetToken: REDACTED,
      invitationId: "id",
    });
  });
});
