import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { loadConfig } from "../src/config.js";

// Never a password-like literal in tests (ADR 0002).
const fakeSecret = randomUUID();

test("production without DB_PASSWORD fails fast", () => {
  assert.throws(() => loadConfig({ NODE_ENV: "production" }), /DB_PASSWORD/);
});

test("NODE_ENV is case-normalized", () => {
  assert.throws(() => loadConfig({ NODE_ENV: "Production" }), /DB_PASSWORD/);
});

test("production with DB_PASSWORD loads it from the environment", () => {
  assert.equal(loadConfig({ NODE_ENV: "production", DB_PASSWORD: fakeSecret }).dbPassword, fakeSecret);
});

test("development works without DB_PASSWORD", () => {
  assert.equal(loadConfig({ NODE_ENV: "development" }).dbPassword, undefined);
});

test("PORT defaults to 3000 and accepts an integer", () => {
  assert.equal(loadConfig({}).port, 3000);
  assert.equal(loadConfig({ PORT: "8080" }).port, 8080);
});

test("invalid PORT throws", () => {
  for (const PORT of ["abc", "0", "65536", "3.5", "-1"]) {
    assert.throws(() => loadConfig({ PORT }), /PORT/, PORT);
  }
});
