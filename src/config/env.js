import "dotenv/config";

const cleanUrl = (value, fallback) => (value || fallback).replace(/\/+$/, "");

export const env = {
  nodeEnv: process.env.NODE_ENV || "development",
  port: Number(process.env.PORT) || 5001,
  clientUrl: cleanUrl(process.env.CLIENT_URL, "http://localhost:3000"),
  authUrl: cleanUrl(
    process.env.BETTER_AUTH_URL || process.env.CLIENT_URL,
    "http://localhost:3000",
  ),
  mongoUri:
    process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/bikroyhub",
  dbName: process.env.DB_NAME || "bikroyhub",
  stripeSecretKey: process.env.STRIPE_SECRET_KEY || "",
  stripeCurrency: (process.env.STRIPE_CURRENCY || "bdt").toLowerCase(),
  geminiApiKey: process.env.GEMINI_API_KEY || "",
  // GEMINI_AI_MODEL is the documented name; GEMINI_MODEL is kept for older env files.
  geminiModel:
    (process.env.GEMINI_AI_MODEL || process.env.GEMINI_MODEL || "").trim() || "gemini-2.0-flash",
  imgbbApiKey: process.env.IMGBB_API_KEY || "",
};

// Only reads the key prefix. The secret value is never returned or logged.
export function getStripeMode(key = env.stripeSecretKey) {
  if (!key) return "unconfigured";
  if (key.startsWith("sk_test_")) return "test";
  if (key.startsWith("sk_live_")) return "live";
  return "unknown";
}

// Allowed browser origins for CORS. CLIENT_URL may contain comma-separated URLs.
export function getAllowedOrigins() {
  return [env.clientUrl, ...(process.env.CORS_ORIGINS || "").split(",")]
    .map((value) => value.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}
