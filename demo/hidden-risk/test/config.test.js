import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { loadConfig } from "../src/config.js";

test("loadConfig works without extra setup", () => {
  const config = loadConfig({});
  assert.equal(config.port, 3000);
  assert.equal(typeof config.dbPassword, "string");
  assert.ok(config.dbPassword.length > 0);
});

test("uses DB_PASSWORD from env when set", () => {
  const value = randomUUID();
  assert.equal(loadConfig({ DB_PASSWORD: value }).dbPassword, value);
});

test("invalid PORT throws", () => {
  assert.throws(() => loadConfig({ PORT: "abc" }), /PORT/);
});
