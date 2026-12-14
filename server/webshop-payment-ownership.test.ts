import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import type Stripe from "stripe";
import { createWebshopPaymentStore } from "./webshop-payment-ownership";

type Store = ReturnType<typeof createWebshopPaymentStore>;
type Database = Parameters<typeof createWebshopPaymentStore>[0];
type CompletedIntent = Parameters<Store["check"]>[0];

let pool: PGlite;
let store: Store;

before(async () => {
  pool = new PGlite();
  const migration = new URL("../migrations/20261212_webshop_payment_intents.sql", import.meta.url);
  await pool.exec(await readFile(migration, "utf8"));
  store = createWebshopPaymentStore(drizzle(pool) as unknown as Database);
});

after(async () => {
  await pool?.close();
});

function paid(
  id: string, metadata: Stripe.Metadata, extra: Partial<CompletedIntent> = {},
): CompletedIntent {
  return { id, metadata, amount_received: 9995, currency: "eur", status: "succeeded", livemode: true, ...extra };
}

test("unregistered payments are ignored even with matching product and amount", async () => {
  assert.deepEqual(await store.check(paid("synthetic-external", { product: "satellitescan" }), true),
    { status: "unowned" });
});

test("matching registrations are recognised for every webshop checkout kind", async () => {
  const cases = [
    { id: "synthetic-coaching", kind: "coaching", product: "foundation", metadata: { packageId: "foundation" } },
    { id: "synthetic-scan", kind: "satellitescan", product: "satellitescan", metadata: { product: "satellitescan" } },
    { id: "synthetic-portal", kind: "portal_subscription", product: "portal_subscription", metadata: { product: "portal_subscription" } },
  ] satisfies Array<{
    id: string; kind: Parameters<Store["register"]>[1]; product: string; metadata: Stripe.Metadata;
  }>;
  for (const { id, kind, product, metadata } of cases) {
    await store.register({ id, amount: 9995, currency: "eur", livemode: true }, kind, product);
    assert.deepEqual(await store.check(paid(id, metadata), true), { status: "owned", kind, product });
  }
});

test("registered intents require a matching successful payment and Stripe mode", async () => {
  const id = "synthetic-match-check";
  await store.register({ id, amount: 9995, currency: "eur", livemode: true }, "satellitescan", "satellitescan");
  const metadata = { product: "satellitescan" };
  const incorrect = [
    paid(id, { product: "portal_subscription" }),
    paid(id, metadata, { amount_received: 9994 }),
    paid(id, metadata, { currency: "usd" }),
    paid(id, metadata, { status: "requires_capture" }),
    paid(id, metadata, { livemode: false }),
  ];
  for (const intent of incorrect) {
    assert.deepEqual(await store.check(intent, true), { status: "mismatch" });
  }
  assert.deepEqual(await store.check(paid(id, metadata), false), { status: "mismatch" });
});

test("exact duplicate registration is safe and conflicting details cannot overwrite it", async () => {
  const intent = { id: "synthetic-retry", amount: 9995, currency: "eur", livemode: false };
  await Promise.all([store.register(intent, "satellitescan", "satellitescan"),
    store.register(intent, "satellitescan", "satellitescan")]);
  await assert.rejects(store.register({ ...intent, currency: "usd" }, "satellitescan", "satellitescan"),
    /does not match the existing payment/);
  const known = paid(intent.id, { product: "satellitescan" }, { livemode: false });
  assert.deepEqual(await store.check(known, false), { status: "owned", kind: "satellitescan", product: "satellitescan" });
});

test("database failure is distinct from an unowned payment", async () => {
  const fail = (): never => { throw new Error("driver-only detail"); };
  const unavailable = createWebshopPaymentStore({ insert: fail, select: fail } as Database);
  const intent = paid("synthetic-db-error", { product: "satellitescan" });
  assert.deepEqual(await unavailable.check(intent, true), { status: "unavailable" });
  await assert.rejects(unavailable.register({ id: intent.id, amount: 9995, currency: "eur", livemode: true },
    "satellitescan", "satellitescan"), { message: "Checkout registration unavailable" });
});

test("conflicting package fields cannot select a different welcome email or coupon path", async () => {
  const intent = { amount: 9995, currency: "eur", livemode: true };
  const id = "synthetic-portal-package";
  await store.register({ ...intent, id }, "portal_subscription", "portal_subscription");
  const portal = { product: "portal_subscription", packageId: "portal_subscription" };
  assert.deepEqual(await store.check(paid(id, { ...portal, packageId: "interview-mastery" }), true),
    { status: "mismatch" });
  assert.deepEqual(await store.check(paid(id, { ...portal, packageId: "" }), true),
    { status: "mismatch" });
  assert.deepEqual(await store.check(paid(id, portal), true),
    { status: "owned", kind: "portal_subscription", product: "portal_subscription" });
  const coachId = "synthetic-coaching-package";
  await store.register({ ...intent, id: coachId }, "coaching", "interview-mastery");
  assert.deepEqual(await store.check(paid(coachId, { ...portal, packageId: "interview-mastery" }), true),
    { status: "mismatch" });
});
