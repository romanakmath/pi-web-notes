import test from "node:test";
import assert from "node:assert/strict";
import {
  cleanTitle,
  createTitleCache,
  decodeEntities,
  extractHtmlTitle,
  extractInstantTitle,
  extractSingleUrl,
  formatMarkdownLink,
  hostnameFromUrl,
  isPlainHttpUrl,
  shouldWrapSelection,
  stripZeroWidth,
} from "../public/paste.js";
import {
  isPrivateOrReservedIp,
  resolveSafeAddress,
  validateTargetUrl,
} from "../server/url-title.mjs";

test("decodeEntities decodes named, decimal, and hex entities in one pass", () => {
  assert.equal(decodeEntities("A &amp; B &lt;3&gt; &quot;ok&quot; &#39;x&#39; &#x2014; &ndash;"), 'A & B <3> "ok" \'x\' — –');
  assert.equal(decodeEntities("&amp;lt;tag&amp;gt;"), "&lt;tag&gt;");
  assert.equal(decodeEntities("bad &#99999999; &#xD800;"), "bad &#99999999; &#xD800;");
});

test("cleanTitle strips ZWSP, collapses whitespace, and trims trailing brand suffixes", () => {
  assert.equal(stripZeroWidth("\u200Bhello\uFEFFworld"), "helloworld");
  assert.equal(cleanTitle("  Foo\u00a0\u00a0Bar \n  - YouTube "), "Foo Bar");
  assert.equal(cleanTitle("repo/name | GitHub"), "repo/name");
  assert.equal(cleanTitle("Article – Wikipedia"), "Article");
  assert.equal(cleanTitle("Search - Google"), "Search");
  assert.equal(cleanTitle("YouTube"), "YouTube");
});

test("extractSingleUrl accepts only a single plain http(s) URL", () => {
  assert.equal(extractSingleUrl({ text: "  https://example.com/a?b=1&c=2  " }), "https://example.com/a?b=1&c=2");
  assert.equal(extractSingleUrl({ text: "https://a.com https://b.com" }), null);
  assert.equal(extractSingleUrl({ text: "see https://example.com" }), null);
  assert.equal(extractSingleUrl({ text: "ftp://example.com/file" }), null);
  assert.equal(extractSingleUrl({ text: "javascript:alert(1)" }), null);
  assert.equal(extractSingleUrl({ text: "", uriList: "# comment\nhttps://example.com/from-uri\n" }), "https://example.com/from-uri");
  assert.equal(extractSingleUrl({ text: "Readable label", uriList: "https://example.com/from-uri" }), null);
  assert.equal(isPlainHttpUrl("https://example.com"), true);
  assert.equal(isPlainHttpUrl("not a url"), false);
});

test("extractInstantTitle reads single matching anchor and rejects bare URLs or multi-word snippets", () => {
  assert.equal(
    extractInstantTitle('<!--StartFragment--><a href="https://example.com/x?a=1&amp;b=2">Cool &amp; Fast - YouTube</a><!--EndFragment-->', "https://example.com/x?a=1&b=2"),
    "Cool & Fast",
  );
  assert.equal(
    extractInstantTitle('<a href="https://example.com/x">https://example.com/x</a>', "https://example.com/x"),
    null,
  );
  assert.equal(
    extractInstantTitle('<p>Intro <a href="https://example.com/x">Link</a> trailing</p>', "https://example.com/x"),
    null,
  );
  assert.equal(
    extractInstantTitle('<a href="https://other.example/">Other</a>', "https://example.com/x"),
    null,
  );
  assert.equal(
    extractInstantTitle('<a href="https://a.com">A</a><a href="https://b.com">B</a>', "https://a.com"),
    null,
  );
});

test("extractHtmlTitle decodes entities once and cleans suffixes", () => {
  assert.equal(
    extractHtmlTitle("<html><head><title>A &amp; B\n | GitHub</title></head><body>x</body></html>"),
    "A & B",
  );
  assert.equal(extractHtmlTitle("<html><head></head></html>"), "");
});

test("formatMarkdownLink escapes brackets and angle-wraps only unsafe URLs", () => {
  assert.equal(formatMarkdownLink("[1] Note", "https://example.com/doc"), "[\\[1\\] Note](https://example.com/doc)");
  assert.equal(formatMarkdownLink("Foo (bar)", "https://en.wikipedia.org/wiki/Foo_(bar)"), "[Foo (bar)](https://en.wikipedia.org/wiki/Foo_(bar))");
  assert.equal(formatMarkdownLink("Doc", "https://example.com/a(b"), "[Doc](<https://example.com/a(b>)");
  assert.equal(formatMarkdownLink("Doc", "https://example.com/a b"), "[Doc](<https://example.com/a b>)");
  assert.equal(formatMarkdownLink("", "https://www.example.com/path"), "[example.com](https://www.example.com/path)");
  assert.equal(hostnameFromUrl("https://www.example.com/path"), "example.com");
});

test("shouldWrapSelection wraps non-URL selections only", () => {
  assert.equal(shouldWrapSelection("read this"), true);
  assert.equal(shouldWrapSelection("   "), false);
  assert.equal(shouldWrapSelection("https://example.com/old"), false);
});

test("createTitleCache expires entries and evicts oldest beyond maxEntries", () => {
  const cache = createTitleCache({ ttlMs: 1000, maxEntries: 2 });
  cache.set("https://a.com", "A", 0);
  cache.set("https://b.com", "B", 100);
  assert.equal(cache.get("https://a.com", 200), "A"); // refresh A
  cache.set("https://c.com", "C", 300); // evicts B
  assert.equal(cache.get("https://b.com", 400), null);
  assert.equal(cache.get("https://a.com", 400), "A");
  assert.equal(cache.get("https://a.com", 1000), null); // expired
});

test("isPrivateOrReservedIp blocks loopback, private, CGNAT, metadata, and mapped IPv6", () => {
  for (const blocked of [
    "0.0.0.0",
    "10.0.0.1",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "192.168.1.1",
    "::1",
    "::",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "fe80::1",
    "fc00::1",
    "fd12:3456::1",
    "ff02::1",
    "64:ff9b::127.0.0.1",
    "2002:7f00:1::",
    "2001:db8::1",
    "not-an-ip",
  ]) {
    assert.equal(isPrivateOrReservedIp(blocked), true, `expected blocked: ${blocked}`);
  }
  for (const allowed of ["1.1.1.1", "8.8.8.8", "93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"]) {
    assert.equal(isPrivateOrReservedIp(allowed), false, `expected allowed: ${allowed}`);
  }
});

test("validateTargetUrl and resolveSafeAddress enforce strict URL and DNS policy", async () => {
  assert.equal(validateTargetUrl("https://example.com/path").href, "https://example.com/path");
  assert.throws(() => validateTargetUrl("file:///etc/passwd"));
  assert.throws(() => validateTargetUrl("http://user:pass@example.com/"));
  assert.throws(() => validateTargetUrl("ftp://example.com/"));
  assert.equal(await resolveSafeAddress("127.0.0.1"), null);
  assert.equal(await resolveSafeAddress("[::1]"), null);
  assert.deepEqual(
    await resolveSafeAddress("example.com", async () => [{ address: "93.184.216.34", family: 4 }]),
    { address: "93.184.216.34", family: 4 },
  );
  // Reject if ANY resolved address is private.
  assert.equal(
    await resolveSafeAddress("mixed.example", async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ]),
    null,
  );
});
