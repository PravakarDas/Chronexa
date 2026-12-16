// URL policy for rendered Markdown: only absolute http, https and mailto.
import { describe, expect, it } from "vitest";
import { safeMarkdownUrl } from "../safe-url";

describe("safeMarkdownUrl", () => {
  it("keeps http, https and mailto URLs", () => {
    expect(safeMarkdownUrl("https://example.test/a?b=1#c")).toBe(
      "https://example.test/a?b=1#c",
    );
    expect(safeMarkdownUrl("http://example.test")).toBe("http://example.test/");
    expect(safeMarkdownUrl("mailto:someone@example.test")).toBe(
      "mailto:someone@example.test",
    );
  });

  it("drops dangerous and ambiguous URLs", () => {
    for (const bad of [
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      " javascript:alert(1)",
      "java\tscript:alert(1)",
      "data:text/html;base64,PHNjcmlwdD4=",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "//evil.example.test/x",
      "/admin",
      "relative/path",
      "#anchor",
      "https://user:pass@example.test",
      "https://exa mple.test",
      "",
    ]) {
      expect(safeMarkdownUrl(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});
