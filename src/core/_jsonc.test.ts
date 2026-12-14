import { describe, expect, it } from "vitest";
import { stripJsonc } from "./_jsonc.js";

describe("stripJsonc", () => {
  it("strips UTF-8 BOM, line comments, block comments, and trailing commas", () => {
    const raw = `\uFEFF{
      // line comment
      "providers": {
        /* block comment
           spanning lines */
        "custom": {
          "baseUrl": "https://example.com/v1", // inline comment
          "headers": {
            "X-Test": "value",
          },
        },
      },
      "list": [1, 2, ],
    }`;

    const stripped = stripJsonc(raw);
    expect(stripped).not.toContain("line comment");
    expect(stripped).not.toContain("inline comment");
    expect(stripped).not.toContain("block comment");
    expect(stripped).toContain('"baseUrl": "https://example.com/v1"');
    expect(stripped).not.toMatch(/,\s*[}\]]/);
  });

  it("preserves comment-like sequences and commas inside double-quoted strings", () => {
    const raw = `{
      "url": "https://example.com/v1 // not a comment",
      "block": "/* also not a comment */",
      "escaped": "quote \\" // still inside string, ]}",
      "trailing": "a, }",
    }`;

    const stripped = stripJsonc(raw);
    expect(stripped).toContain("https://example.com/v1 // not a comment");
    expect(stripped).toContain("/* also not a comment */");
    expect(stripped).toContain('quote \\" // still inside string, ]}');
    expect(stripped).toContain('"trailing": "a, }"');
    expect(stripped).not.toMatch(/,\s*\}\s*$/);
  });

  it("handles CRLF line endings inside comments", () => {
    const raw = '{\r\n  // crlf comment\r\n  /* line1\r\nline2 */\r\n  "a": 1,\r\n}';
    const stripped = stripJsonc(raw);
    expect(stripped).toContain('"a": 1');
    expect(stripped).not.toContain("crlf comment");
  });
});
