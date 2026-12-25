import assert from "node:assert/strict";
import { test } from "node:test";
import { authenticate } from "../src/auth";
import { parseDestination, parsePath } from "../src/path";
import { parseRange } from "../src/range";
import { escapeXml } from "../src/xml";
import type { Env } from "../src/types";

test("parsePath normalizes and decodes per segment", () => {
  assert.equal(parsePath("/").path, "/");
  assert.equal(parsePath("//docs//a%20b.txt").path, "/docs/a b.txt");
  assert.equal(parsePath("/docs/").trailingSlash, true);
  assert.equal(parsePath("/docs/a.txt").parentPath, "/docs");
  assert.equal(parsePath("/a.txt").parentPath, "/");
  assert.equal(parsePath("/中文/檔案.txt").name, "檔案.txt");
});

test("parsePath rejects traversal and encoded separators", () => {
  for (const p of ["/../etc/passwd", "/docs/../../x", "/a%2Fb", "/a%5Cb", "/%00", "/./x"]) {
    assert.throws(() => parsePath(p), Error, p);
  }
});

test("parseDestination requires same origin", () => {
  const url = new URL("https://dav.example.com/a.txt");
  assert.equal(parseDestination("https://dav.example.com/b.txt", url).path, "/b.txt");
  assert.throws(() =>
    parseDestination("https://evil.example.com/b.txt", url),
  );
});

test("parseRange handles open, closed and suffix ranges", () => {
  assert.deepEqual(parseRange("bytes=0-99", 1000), { start: 0, end: 99 });
  assert.deepEqual(parseRange("bytes=900-", 1000), { start: 900, end: 999 });
  assert.deepEqual(parseRange("bytes=-100", 1000), { start: 900, end: 999 });
  assert.deepEqual(parseRange("bytes=0-99999", 1000), { start: 0, end: 999 });
  assert.equal(parseRange(null, 1000), null);
  assert.throws(() => parseRange("bytes=1000-", 1000));
  assert.throws(() => parseRange("bytes=0-1,5-6", 1000));
});

test("escapeXml escapes markup", () => {
  assert.equal(escapeXml(`<a href="x">&'</a>`), "&lt;a href=&quot;x&quot;&gt;&amp;&apos;&lt;/a&gt;");
});

test("authenticate fails closed and checks roles", () => {
  const req = (auth?: string) =>
    new Request("https://dav.example.com/", {
      headers: auth ? { Authorization: auth } : {},
    });
  const basic = (u: string, p: string) => "Basic " + btoa(`${u}:${p}`);

  assert.throws(() => authenticate(req(), {} as Env));
  const env = {
    WEBDAV_USERNAME: "webdav",
    WEBDAV_PASSWORD: "secret",
    WEBDAV_READONLY_USERNAME: "reader",
    WEBDAV_READONLY_PASSWORD: "look",
  } as Env;
  assert.equal(authenticate(req(basic("webdav", "secret")), env).role, "write");
  assert.equal(authenticate(req(basic("reader", "look")), env).role, "read");
  assert.throws(() => authenticate(req(basic("webdav", "wrong")), env));
  assert.throws(() => authenticate(req(), env));
});
