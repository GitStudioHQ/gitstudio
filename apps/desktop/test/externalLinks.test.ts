import { test } from "node:test";
import assert from "node:assert/strict";
import { allowedExternal, openExternalSafely, type CannotOpen } from "../src/main/externalLinks";

test("only http, https and mailto links reach the OS", async () => {
  const opened: string[] = [];
  const open = async (u: string) => void opened.push(u);
  for (const u of ["https://github.com/x", "http://example.com", "mailto:someone@example.com", "file:///etc/passwd", "smb://host/share", "vscode://x", "javascript:alert(1)", "not a url"]) {
    await openExternalSafely(u, open, () => assert.fail("nothing here is refused"));
  }
  assert.deepEqual(opened, ["https://github.com/x", "http://example.com", "mailto:someone@example.com"]);
  assert.equal(allowedExternal("ftp://x"), undefined);
});

test("a mailto: the OS can't open (no mail app) is said with the address, never rejected", async () => {
  const said: CannotOpen[] = [];
  const refuse = async () => {
    throw new Error("Failed to open: Application not found (0x800401F5)");
  };
  await openExternalSafely("mailto:j%C3%BCrgen@example.com", refuse, (w) => said.push(w));
  await openExternalSafely("https://example.com/a?b=1", refuse, (w) => said.push(w));
  await openExternalSafely("mailto:?to=x@example.com", refuse, (w) => said.push(w));
  assert.deepEqual(said, [
    { url: "mailto:j%C3%BCrgen@example.com", kind: "mail", target: "jürgen@example.com" },
    { url: "https://example.com/a?b=1", kind: "web", target: "https://example.com/a?b=1" },
    { url: "mailto:?to=x@example.com", kind: "mail", target: "mailto:?to=x@example.com" },
  ]);
});
