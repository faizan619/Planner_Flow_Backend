import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { api, startServer, stopServer, verifiedUser } from "./helpers/server.mjs";

before(startServer, { timeout: 240_000 });
after(stopServer);

const sync = (token, cursor, changes = {}) => api("POST", "/api/v1/sync", { token, body: { cursor, changes } });

const routine = (overrides = {}) => ({
  id: randomUUID(),
  name: "Bus to college",
  amountMinor: 1_000,
  currency: "INR",
  category: "transport",
  method: "cash",
  days: "0111111",
  timesPerDay: 2,
  startDate: "2026-11-30",
  status: "active",
  updatedAt: Date.now(),
  deletedAt: null,
  ...overrides,
});

describe("routines", () => {
  test("a routine round-trips, and its added expenses (version-8 ids, early updatedAt) sync like any other", async () => {
    const { accessToken } = await verifiedUser();
    const bus = routine();
    const added = {
      id: "3f2a9c1e-7b4d-8e5f-9a8b-123456789012",
      kind: "expense",
      amountMinor: 1_000,
      currency: "INR",
      category: "transport",
      method: "cash",
      date: "2026-11-30",
      note: "Bus to college",
      owedId: null,
      subscriptionId: null,
      updatedAt: Date.parse("2026-11-30T00:00:00Z"),
      deletedAt: null,
    };
    const res = await sync(accessToken, 0, { routines: [bus], transactions: [added] });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.rejected, []);
    const back = (await sync(accessToken, 0)).body.changes;
    assert.equal(back.routines.length, 1);
    const { seq: _seq, ...pulled } = back.routines[0];
    assert.deepEqual(pulled, bus);
    assert.equal(back.transactions[0].id, added.id);
  });

  test("bad days, trips and status are refused", async () => {
    const { accessToken } = await verifiedUser();
    const bad = [routine({ days: "0000000" }), routine({ days: "01111" }), routine({ timesPerDay: 0 }), routine({ timesPerDay: 7 }), routine({ status: "stopped" })];
    const res = await sync(accessToken, 0, { routines: bad });
    assert.equal(res.status, 200);
    assert.equal(res.body.rejected.length, bad.length);
  });

  test("routines are in the data export", async () => {
    const { accessToken } = await verifiedUser();
    await sync(accessToken, 0, { routines: [routine({ name: "Chai" })] });
    const link = await api("POST", "/api/v1/export/link", { token: accessToken, body: { format: "json" } });
    assert.equal(link.status, 201);
    const file = await fetch(link.body.url);
    const data = await file.json();
    assert.equal(data.routines[0].name, "Chai");
    assert.equal(data.routines[0].timesPerDay, 2);
  });
});
