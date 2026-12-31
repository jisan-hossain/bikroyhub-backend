import Stripe from "stripe";
import { env, getStripeMode } from "./env.js";

let stripeClient = null;

export function getStripe() {
  if (!env.stripeSecretKey) {
    const error = new Error(
      "Stripe is not configured. Add STRIPE_SECRET_KEY to backend/.env",
    );
    error.status = 503;
    error.code = "STRIPE_NOT_CONFIGURED";
    throw error;
  }
  if (!stripeClient) {
    stripeClient = new Stripe(env.stripeSecretKey);
  }
  return stripeClient;
}

export { getStripeMode };
