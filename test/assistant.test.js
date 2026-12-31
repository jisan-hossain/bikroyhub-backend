import test from "node:test";
import assert from "node:assert/strict";

import { cleanEnvValue, cleanGeminiModel } from "../src/config/env.js";
import {
  FALLBACK_GEMINI_MODELS,
  GEMINI_PER_MODEL_TIMEOUT_MS,
  GEMINI_TOTAL_DEADLINE_MS,
  GeminiError,
  askGemini,
  buildModelCandidates,
  classifyGeminiHttpError,
  detectQueryIntent,
  fallbackAssistant,
  redactSecrets,
  sanitizeHistory,
} from "../src/modules/ai/assistant.routes.js";

test("env helpers trim whitespace, strip quotes and normalize models/ prefix", () => {
  assert.equal(cleanEnvValue('  "abc123"  '), "abc123");
  assert.equal(cleanEnvValue("'abc123'"), "abc123");
  assert.equal(cleanEnvValue("  plain  "), "plain");
  assert.equal(cleanGeminiModel(" models/gemini-2.0-flash "), "gemini-2.0-flash");
  assert.equal(cleanGeminiModel('""'), "gemini-2.0-flash");
});

test("redactSecrets strips exact keys, AQ. keys and AIza-style tokens", () => {
  assert.equal(
    redactSecrets(
      "Bad key my-secret-token, AQ.AbCdEfGhIjKlMnOpQrStUvWxYz123 and AIzaSyD1234567890123456789012",
      "my-secret-token",
    ),
    "Bad key [REDACTED], [REDACTED] and [REDACTED]",
  );
});

test("buildModelCandidates deduplicates configured model with fallback chain", () => {
  assert.deepEqual(buildModelCandidates("models/gemini-3.8-flash"), [
    "gemini-3.8-flash",
    ...FALLBACK_GEMINI_MODELS.filter((model) => model !== "gemini-3.8-flash"),
  ]);
  assert.equal(buildModelCandidates("custom-flash")[0], "custom-flash");
});

test("classifyGeminiHttpError maps model, quota, auth, bad request and upstream errors accurately", () => {
  const modelErr = classifyGeminiHttpError(404, "models/bad-model is not found", "NOT_FOUND");
  assert.ok(modelErr instanceof GeminiError);
  assert.equal(modelErr.code, "GEMINI_MODEL_UNAVAILABLE");

  const unsupportedErr = classifyGeminiHttpError(400, "Model does not exist for api version", "NOT_FOUND");
  assert.equal(unsupportedErr.code, "GEMINI_MODEL_UNAVAILABLE");

  const rateErr = classifyGeminiHttpError(429, "Too many requests", "RESOURCE_EXHAUSTED");
  assert.equal(rateErr.code, "GEMINI_RATE_LIMITED");

  const quotaErr = classifyGeminiHttpError(403, "Quota exceeded", "RESOURCE_EXHAUSTED", "RATE_LIMIT_EXCEEDED");
  assert.equal(quotaErr.code, "GEMINI_RATE_LIMITED");

  const keyReasonErr = classifyGeminiHttpError(400, "API key not valid.", "INVALID_ARGUMENT", "API_KEY_INVALID");
  assert.equal(keyReasonErr.code, "GEMINI_API_KEY_INVALID");
  assert.equal(keyReasonErr.upstreamReason, "API_KEY_INVALID");

  const authErr = classifyGeminiHttpError(401, "Unauthorized", "UNAUTHENTICATED");
  assert.equal(authErr.code, "GEMINI_API_KEY_INVALID");

  // Generic HTTP 400 payload error must NOT be falsely blamed on GEMINI_API_KEY.
  const badRequestErr = classifyGeminiHttpError(400, "JSON mode is not enabled for this model", "INVALID_ARGUMENT");
  assert.equal(badRequestErr.code, "GEMINI_BAD_REQUEST");

  const serverErr = classifyGeminiHttpError(503, "Backend overloaded", "UNAVAILABLE");
  assert.equal(serverErr.code, "GEMINI_UNAVAILABLE");
});

test("sanitizeHistory trims to 6 items, drops leading assistant turn, and maps roles", () => {
  const raw = [
    { role: "assistant", content: "Old greeting should be dropped when leading" },
    { role: "user", content: "First user" },
    { role: "assistant", content: "First reply" },
    { role: "user", content: "   " },
    { role: "user", content: "Second user" },
    { role: "assistant", content: "Second reply" },
    { role: "user", content: "Third user" },
    { role: "assistant", content: "x".repeat(700) },
  ];
  const cleaned = sanitizeHistory(raw);
  assert.ok(cleaned.length <= 6);
  assert.equal(cleaned[0].role, "user");
  assert.equal(cleaned[cleaned.length - 1].role, "model");
  assert.equal(cleaned[cleaned.length - 1].parts[0].text.length, 500);
  assert.deepEqual(sanitizeHistory(null), []);
});

test("detectQueryIntent separates marketplace, general (including Bangla), and hybrid prompts", () => {
  assert.equal(detectQueryIntent("How do refunds work?"), "marketplace");
  assert.equal(detectQueryIntent("Laptop under 70000 taka"), "marketplace");
  assert.equal(detectQueryIntent("Compare SSD vs HDD for a student laptop"), "general");
  assert.equal(detectQueryIntent("Explain how HTTPS works"), "general");
  assert.equal(detectQueryIntent("DDR4 আর DDR5 RAM-এর পার্থক্য কী?"), "general");
  assert.equal(detectQueryIntent("Tips for buying a used phone under 20000 taka"), "hybrid");
});

test("fallbackAssistant avoids false substring matches and skips DB cards on pure general questions", () => {
  const candidates = [
    {
      _id: "66f100000000000000000001",
      title: "Samsung Galaxy A54 5G (8GB RAM)",
      description: "Used phone in great condition",
      price: 34500,
      category: "Electronics",
      condition: "used",
      location: "Dhaka",
      isFeatured: true,
    },
    {
      _id: "66f100000000000000000002",
      title: "Clean Code & JavaScript Book Bundle",
      description: "Bundle of three programming books",
      price: 1650,
      category: "Books",
      condition: "used",
      location: "Mirpur, Dhaka",
      isFeatured: false,
    },
  ];

  // Explicit shopping query with word-boundary "ram" matches Electronics only, not "programming" Books.
  const found = fallbackAssistant("phone with ram under 35000 taka", candidates);
  assert.equal(found.mode, "marketplace");
  assert.deepEqual(found.recommendedListingIds, ["66f100000000000000000001"]);
  assert.equal(found.generalAdvice, "");

  const faq = fallbackAssistant("How do refunds work?", candidates);
  assert.equal(faq.mode, "marketplace");
  assert.deepEqual(faq.faqIds, ["refund"]);
  assert.equal(faq.recommendedListingIds.length, 0);

  // Bangla DDR4 vs DDR5 comparison question must NOT dump unrelated Electronics/Books cards.
  const ddr = fallbackAssistant("DDR4 আর DDR5 RAM-এর পার্থক্য কী?", candidates);
  assert.equal(ddr.mode, "general");
  assert.equal(ddr.recommendedListingIds.length, 0);
  assert.match(ddr.reply, /Gemini/i);
});

test("askGemini sends x-goog-api-key header, no key in URL, systemInstruction and multi-turn contents", async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  let capturedHeaders = null;
  let capturedBody = null;

  try {
    globalThis.fetch = async (url, options) => {
      capturedUrl = String(url);
      capturedHeaders = options.headers;
      capturedBody = JSON.parse(options.body);
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      mode: "hybrid",
                      reply: "Here is a matching phone from Bechedaw.",
                      generalAdvice: "Check battery health and IMEI before paying.",
                      recommendedListingIds: ["66f100000000000000000001"],
                      suggestedCategories: ["Electronics"],
                      faqIds: [],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const result = await askGemini(
      "Phone under 20000 with inspection tips",
      [{ _id: "66f100000000000000000001", title: "Phone" }],
      [
        { role: "user", content: "Hi" },
        { role: "assistant", content: "Hello!" },
      ],
      "hybrid",
    );

    assert.equal(capturedUrl.includes("key="), false);
    assert.ok("x-goog-api-key" in capturedHeaders);
    assert.equal(result.mode, "hybrid");
    assert.equal(result.generalAdvice, "Check battery health and IMEI before paying.");
    assert.deepEqual(result.recommendedListingIds, ["66f100000000000000000001"]);
    assert.ok(capturedBody.systemInstruction?.parts?.[0]?.text);
    assert.equal(capturedBody.contents.length, 3);
    assert.equal(capturedBody.contents[0].role, "user");
    assert.equal(capturedBody.contents[1].role, "model");
    assert.equal(capturedBody.contents[2].role, "user");

    // 404 on primary model falls through to the next model and succeeds (never mapped to invalid key).
    const attemptedUrls = [];
    globalThis.fetch = async (url) => {
      attemptedUrls.push(String(url));
      if (attemptedUrls.length === 1) {
        return new Response(JSON.stringify({ error: { message: "model not found", status: "NOT_FOUND" } }), { status: 404 });
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify({ mode: "general", reply: "Fallback model answered." }) }],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const recovered = await askGemini("Hello", [], [], "general");
    assert.equal(recovered.reply, "Fallback model answered.");
    assert.equal(attemptedUrls.length, 2);

    // All models returning 404 still throws GEMINI_MODEL_UNAVAILABLE (never GEMINI_API_KEY_INVALID).
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: { message: "model not found", status: "NOT_FOUND" } }), { status: 404 });
    await assert.rejects(
      () => askGemini("Hello", [], [], "general"),
      (err) => err instanceof GeminiError && err.code === "GEMINI_MODEL_UNAVAILABLE",
    );

    // 400 API_KEY_INVALID fails fast without retrying fallback models.
    let keyAttempts = 0;
    globalThis.fetch = async () => {
      keyAttempts += 1;
      return new Response(
        JSON.stringify({
          error: {
            message: "API key not valid. Please pass a valid API key.",
            status: "INVALID_ARGUMENT",
            details: [{ reason: "API_KEY_INVALID" }],
          },
        }),
        { status: 400 },
      );
    };
    await assert.rejects(
      () => askGemini("Hello", [], [], "general"),
      (err) => err instanceof GeminiError && err.code === "GEMINI_API_KEY_INVALID" && err.upstreamReason === "API_KEY_INVALID",
    );
    assert.equal(keyAttempts, 1);

    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          error: {
            message: "JSON mode is not enabled for this model",
            status: "INVALID_ARGUMENT",
          },
        }),
        { status: 400 },
      );
    await assert.rejects(
      () => askGemini("Hello", [], [], "general"),
      (err) => err instanceof GeminiError && err.code === "GEMINI_BAD_REQUEST",
    );

    globalThis.fetch = async () =>
      new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "not json" }] } }] }), {
        status: 200,
      });
    await assert.rejects(
      () => askGemini("Hello", [], [], "general"),
      (err) => err instanceof GeminiError && err.code === "GEMINI_INVALID_RESPONSE",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("askGemini aborts slow model via per-model timeout and respects overall deadline", async () => {
  assert.ok(GEMINI_PER_MODEL_TIMEOUT_MS <= 60000);
  assert.ok(GEMINI_TOTAL_DEADLINE_MS <= 90000);
  assert.ok(GEMINI_TOTAL_DEADLINE_MS < 95000);

  const originalFetch = globalThis.fetch;
  try {
    // Gemini 3+ requests set thinkingConfig.thinkingLevel = "LOW" for low-latency chat,
    // while Gemini 2.x models do not receive thinkingLevel.
    let gemini3Body = null;
    let gemini2Body = null;
    globalThis.fetch = async (url, options) => {
      const target = String(url);
      if (!target.includes("gemini-3.8-flash")) {
        gemini2Body = JSON.parse(options.body);
        return new Response(JSON.stringify({ error: { message: "model not found", status: "NOT_FOUND" } }), {
          status: 404,
        });
      }
      gemini3Body = JSON.parse(options.body);
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify({ mode: "general", reply: "Hi!" }) }],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    await askGemini("hi", [], [], "general");
    assert.equal(gemini3Body?.generationConfig?.thinkingConfig?.thinkingLevel, "LOW");
    if (gemini2Body) {
      assert.equal(gemini2Body.generationConfig?.thinkingConfig, undefined);
    }

    // Hanging fetch must abort on per-model timeout and fail fast after 1 attempt (no fallback cycling).
    let timeoutAttempts = 0;
    globalThis.fetch = async (_url, options) => {
      timeoutAttempts += 1;
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener("abort", () => {
          const abortErr = new Error("Aborted");
          abortErr.name = "AbortError";
          reject(abortErr);
        });
      });
    };
    await assert.rejects(
      () =>
        askGemini("Slow question", [], [], "general", {
          perModelTimeoutMs: 120,
          totalDeadlineMs: 1000,
        }),
      (err) =>
        err instanceof GeminiError &&
        err.code === "GEMINI_TIMEOUT" &&
        typeof err.elapsedMs === "number" &&
        err.elapsedMs >= 100 &&
        err.model.length > 0 &&
        /timed out after \d+ms/i.test(err.message),
    );
    assert.equal(timeoutAttempts, 1);

    // Slow 404 responses that consume the overall deadline must stop before exhausting all fallback models.
    let deadlineAttempts = 0;
    globalThis.fetch = async () => {
      deadlineAttempts += 1;
      await new Promise((resolve) => setTimeout(resolve, 180));
      return new Response(JSON.stringify({ error: { message: "model not found", status: "NOT_FOUND" } }), {
        status: 404,
      });
    };
    await assert.rejects(
      () =>
        askGemini("Budget question", [], [], "general", {
          perModelTimeoutMs: 500,
          totalDeadlineMs: 400,
        }),
      (err) =>
        err instanceof GeminiError &&
        err.code === "GEMINI_TIMEOUT" &&
        /deadline reached/i.test(err.message),
    );
    assert.ok(deadlineAttempts >= 1 && deadlineAttempts < FALLBACK_GEMINI_MODELS.length);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
