import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

// Load backend/.env relative to this file so starting node from the repo root
// still picks up backend/.env. Explicit process.env values (e.g. tests) win.
const backendEnvPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../.env",
);
dotenv.config({ path: backendEnvPath, override: false });

const cleanUrl = (value, fallback) => (value || fallback).replace(/\/+$/, "");

// Trim whitespace and strip accidental wrapping quotes from env values.
export function cleanEnvValue(value) {
  let cleaned = String(value ?? "").trim();
  if (
    cleaned.length >= 2 &&
    ((cleaned.startsWith('"') && cleaned.endsWith('"')) ||
      (cleaned.startsWith("'") && cleaned.endsWith("'")))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  return cleaned;
}

export function cleanGeminiModel(value) {
  const cleaned = cleanEnvValue(value).replace(/^models\//i, "").trim();
  return cleaned || "gemini-2.0-flash";
}

export const env = {
  nodeEnv: process.env.NODE_ENV || "development",
  port: Number(process.env.PORT) || 5001,
  clientUrl: cleanUrl(cleanEnvValue(process.env.CLIENT_URL), "http://localhost:3000"),
  authUrl: cleanUrl(
    cleanEnvValue(process.env.BETTER_AUTH_URL) || cleanEnvValue(process.env.CLIENT_URL),
    "http://localhost:3000",
  ),
  mongoUri:
    cleanEnvValue(process.env.MONGODB_URI) || "mongodb://127.0.0.1:27017/bikroyhub",
  dbName: cleanEnvValue(process.env.DB_NAME) || "bikroyhub",
  stripeSecretKey: cleanEnvValue(process.env.STRIPE_SECRET_KEY),
  stripeCurrency: (cleanEnvValue(process.env.STRIPE_CURRENCY) || "bdt").toLowerCase(),
  geminiApiKey: cleanEnvValue(process.env.GEMINI_API_KEY),
  // GEMINI_AI_MODEL is the documented name; GEMINI_MODEL is kept for older env files.
  geminiModel: cleanGeminiModel(process.env.GEMINI_AI_MODEL || process.env.GEMINI_MODEL),
  imgbbApiKey: cleanEnvValue(process.env.IMGBB_API_KEY),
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
