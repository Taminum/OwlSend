import test from "node:test";
import assert from "node:assert/strict";
import { parseDeepLinkHash } from "../src/deepLinks.ts";
import { signalingUrlForServer } from "../src/runtimeConfig.ts";

test("deep link hash accepts valid receive and pair codes", () => {
  assert.deepEqual(parseDeepLinkHash("#receive=ABCD2345"), {
    action: "receive",
    code: "ABCD2345",
  });
  assert.deepEqual(parseDeepLinkHash("#receive=abcd2345"), {
    action: "receive",
    code: "ABCD2345",
  });
  assert.deepEqual(parseDeepLinkHash("#pair=123456"), { action: "pair", code: "123456" });
});

test("deep link hash rejects invalid actions and codes", () => {
  assert.equal(parseDeepLinkHash("#receive=ABCD1234"), null);
  assert.equal(parseDeepLinkHash("#receive=ABCD234"), null);
  assert.equal(parseDeepLinkHash("#receive=ABCD2345&token=x"), null);
  assert.equal(parseDeepLinkHash("#pair=12345"), null);
  assert.equal(parseDeepLinkHash("#pair=12a456"), null);
  assert.equal(parseDeepLinkHash("#open=123456"), null);
  assert.equal(parseDeepLinkHash(""), null);
});

test("signaling url derives ws/wss from the selected server origin", () => {
  assert.equal(signalingUrlForServer("http://127.0.0.1:18081"), "ws://127.0.0.1:18081/ws");
  assert.equal(signalingUrlForServer("https://send.example.com"), "wss://send.example.com/ws");
  assert.equal(signalingUrlForServer("ftp://example.com"), null);
  assert.equal(signalingUrlForServer("not a url"), null);
});
