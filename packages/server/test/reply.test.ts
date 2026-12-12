/** `urlOrigin` feeds the CSRF origin check and `urlScheme` the cookie `Secure` flag: both lowercase the scheme. */
import { assert, describe, it } from "@effect/vitest";
import { urlOrigin, urlScheme } from "../src/http/reply.ts";

describe("reply url helpers", () => {
  it("lowercases the scheme", () => {
    assert.strictEqual(urlScheme("HTTPS://pressbed.example.com"), "https");
    assert.strictEqual(urlOrigin("HTTPS://Pressbed.example.com/x"), "https://Pressbed.example.com");
  });

  it("returns empty for a value without a scheme", () => {
    assert.strictEqual(urlScheme("pressbed.example.com"), "");
    assert.strictEqual(urlOrigin("pressbed.example.com"), "");
  });
});
