import test from "node:test";
import assert from "node:assert/strict";
import { NATIVE_CLIENT_HEADER, isNativeClientRequest } from "../src/auth/native.ts";

const req = (value: string | string[] | undefined) => ({
  headers: value === undefined ? {} : { [NATIVE_CLIENT_HEADER]: value },
});

test("explicit native client header opts in to token-in-body", () => {
  assert.equal(isNativeClientRequest(req("native")), true);
  assert.equal(isNativeClientRequest(req(" Native ")), true);
});

test("web and missing headers stay on the cookie-only path", () => {
  assert.equal(isNativeClientRequest(req(undefined)), false);
  assert.equal(isNativeClientRequest(req("web")), false);
  assert.equal(isNativeClientRequest(req("tauri")), false);
  assert.equal(isNativeClientRequest(req("")), false);
});

test("array header uses its first value", () => {
  assert.equal(isNativeClientRequest(req(["native", "web"])), true);
  assert.equal(isNativeClientRequest(req(["web", "native"])), false);
});
