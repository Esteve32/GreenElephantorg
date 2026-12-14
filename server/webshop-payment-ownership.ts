import { eq } from "drizzle-orm";
import type Stripe from "stripe";
import { webshopPaymentIntents } from "@shared/schema";
import type { db } from "./db";

type PaymentDatabase = Pick<typeof db, "insert" | "select">;
type CheckoutKind = typeof webshopPaymentIntents.$inferInsert.kind;
type CheckoutIntent = Pick<Stripe.PaymentIntent, "id" | "livemode" | "amount" | "currency">;
type CompletedIntent = Pick<Stripe.PaymentIntent, "id" | "livemode" | "status" | "amount_received" | "currency" | "metadata">;
type PaymentOwnership =
  | { status: "unowned" }
  | { status: "mismatch" }
  | { status: "unavailable" }
  | { status: "owned"; kind: CheckoutKind };

export function createWebshopPaymentStore(database: PaymentDatabase) {
  async function find(paymentIntentId: string) {
    const [registered] = await database.select().from(webshopPaymentIntents)
      .where(eq(webshopPaymentIntents.paymentIntentId, paymentIntentId)).limit(1);
    return registered;
  }

  return {
    async register(intent: CheckoutIntent, kind: CheckoutKind, product: string): Promise<void> {
      try {
        const [created] = await database.insert(webshopPaymentIntents).values({
          paymentIntentId: intent.id,
          livemode: intent.livemode,
          kind,
          product,
          amount: intent.amount,
          currency: intent.currency,
        }).onConflictDoNothing().returning({ id: webshopPaymentIntents.paymentIntentId });
        if (created) return;

        const prior = await find(intent.id);
        if (prior?.kind === kind && prior.product === product && prior.livemode === intent.livemode &&
            prior.amount === intent.amount && prior.currency === intent.currency) return;
      } catch {
        throw new Error("Checkout registration unavailable");
      }
      throw new Error("Checkout registration does not match the existing payment");
    },

    async check(intent: CompletedIntent, eventLivemode: boolean): Promise<PaymentOwnership> {
      let registered;
      try {
        registered = await find(intent.id);
      } catch {
        return { status: "unavailable" };
      }
      if (!registered) return { status: "unowned" };

      const product = registered.kind === "coaching" ? intent.metadata?.packageId : intent.metadata?.product;
      if (intent.status !== "succeeded" || intent.livemode !== eventLivemode ||
          intent.livemode !== registered.livemode || intent.amount_received !== registered.amount ||
          intent.currency !== registered.currency || product !== registered.product) {
        return { status: "mismatch" };
      }
      return { status: "owned", kind: registered.kind };
    },
  };
}
