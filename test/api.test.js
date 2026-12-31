import "dotenv/config";
import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { ObjectId } from "mongodb";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

// ---------------------------------------------------------------------------
// Test environment. These must be set BEFORE any backend module is imported
// because config/env.js reads process.env at import time. dotenv does not
// override variables that already exist.
// ---------------------------------------------------------------------------
process.env.NODE_ENV = "test";
process.env.DB_NAME = "bikroyhub_test";
process.env.STRIPE_SECRET_KEY = "sk_test_unit_test_dummy_key";
process.env.STRIPE_CURRENCY = "bdt";
process.env.GEMINI_API_KEY = "";
process.env.IMGBB_API_KEY = "";
process.env.CORS_ORIGINS = "";
process.env.CLIENT_URL = "http://localhost:3000";

// Fail fast instead of waiting 30s when MongoDB is not running locally.
{
  const uri = process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/bikroyhub";
  const separator = uri.endsWith("?") || uri.endsWith("&") ? "" : uri.includes("?") ? "&" : "?";
  process.env.MONGODB_URI = `${uri}${separator}serverSelectionTimeoutMS=4000`;
}

// A tiny JWKS server that stands in for the Next.js Better Auth instance.
const { privateKey, publicKey } = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
const publicJwk = { ...(await exportJWK(publicKey)), kid: "test-key", alg: "EdDSA", use: "sig" };

const jwksServer = http.createServer((req, res) => {
  if (req.url === "/api/auth/jwks") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ keys: [publicJwk] }));
    return;
  }
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ success: false }));
});
await new Promise((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));
const authUrl = `http://127.0.0.1:${jwksServer.address().port}`;
process.env.BETTER_AUTH_URL = authUrl;

const { default: app } = await import("../src/app.js");
const { connectDB, closeDB, getDB } = await import("../src/config/db.js");
const { finalizePayment, toStripeAmount } = await import("../src/modules/payments/payment.service.js");
const { serializeUser } = await import("../src/utils/helpers.js");

const apiServer = http.createServer(app);
await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
const apiUrl = `http://127.0.0.1:${apiServer.address().port}`;

let skipReason = "";
try {
  await connectDB();
  await getDB().dropDatabase();
} catch (error) {
  skipReason = `MongoDB is not reachable (${error.message}). Integration tests skipped.`;
}

after(async () => {
  apiServer.closeAllConnections?.();
  await new Promise((resolve) => apiServer.close(resolve));
  await new Promise((resolve) => jwksServer.close(resolve));
  if (!skipReason) {
    await getDB().dropDatabase();
    await closeDB();
  }
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const now = new Date();
let keySeq = 0;

async function tokenFor(userId, payloadOverrides = {}) {
  return new SignJWT({ role: "user", ...payloadOverrides })
    .setProtectedHeader({ alg: "EdDSA", kid: "test-key" })
    .setIssuer(authUrl)
    .setAudience(authUrl)
    .setSubject(userId.toString())
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(privateKey);
}

async function api(path, { method = "GET", token, body, rawBody, headers: extraHeaders } = {}) {
  const headers = { ...(extraHeaders || {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined || rawBody !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${apiUrl}${path}`, {
    method,
    headers,
    body: rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

function userDoc(overrides = {}) {
  keySeq += 1;
  return {
    name: `Test User ${keySeq}`,
    email: `user-${keySeq}-${Date.now()}@example.com`,
    emailVerified: true,
    role: "user",
    sellerStatus: "none",
    profileImage: "",
    phone: "",
    address: "",
    businessName: "",
    businessDescription: "",
    isBanned: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Integration suite
// ---------------------------------------------------------------------------
describe("Bechedaw marketplace API", { skip: skipReason || false }, () => {
  const state = {};

  before(async () => {
    const db = getDB();
    const insertUser = async (overrides) => {
      const res = await db.collection("user").insertOne(userDoc(overrides));
      return res.insertedId;
    };

    state.ids = {
      admin: await insertUser({ name: "Admin User", email: "admin@test.local", role: "admin" }),
      seller: await insertUser({ name: "Seller One", email: "seller@test.local", role: "seller", sellerStatus: "approved", businessName: "Seller Store" }),
      seller2: await insertUser({ name: "Seller Two", email: "seller2@test.local", role: "seller", sellerStatus: "approved", businessName: "Second Store" }),
      pendingSeller: await insertUser({ name: "Pending Seller", email: "pending@test.local", role: "seller", sellerStatus: "pending" }),
      buyer: await insertUser({ name: "Buyer One", email: "buyer@test.local", role: "user" }),
      buyer2: await insertUser({ name: "Buyer Two", email: "buyer2@test.local", role: "user" }),
      banned: await insertUser({ name: "Banned User", email: "banned@test.local", role: "user", isBanned: true }),
      applicant: await insertUser({ name: "Applicant One", email: "applicant@test.local", role: "user" }),
      applicant2: await insertUser({ name: "Applicant Two", email: "applicant2@test.local", role: "user" }),
      temp: await insertUser({ name: "Temp User", email: "temp@test.local", role: "user" }),
    };

    state.tokens = {};
    for (const [key, id] of Object.entries(state.ids)) {
      state.tokens[key] = await tokenFor(id);
    }
    // A token signed by a different key must be rejected.
    const rogue = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
    state.rogueToken = await new SignJWT({ role: "admin" })
      .setProtectedHeader({ alg: "EdDSA", kid: "test-key" })
      .setIssuer(authUrl)
      .setAudience(authUrl)
      .setSubject(state.ids.admin.toString())
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(rogue.privateKey);
  });

  // -------------------------------------------------------------------------
  test("health endpoint reports configuration without leaking secrets", async () => {
    const res = await api("/api/health");
    assert.equal(res.status, 200);
    assert.equal(res.data.success, true);
    assert.equal(res.data.database, "connected");
    assert.equal(res.data.stripeMode, "test");
    assert.equal(res.data.stripeConfigured, true);
    assert.equal(res.data.geminiConfigured, false);
    assert.equal(res.data.imgbbConfigured, false);
    assert.doesNotMatch(JSON.stringify(res.data), /dummy_key/);
  });

  test("JWT verification, RBAC and banned-account enforcement", async () => {
    const { ids, tokens } = state;

    assert.equal((await api("/api/users/me")).status, 401);
    assert.equal((await api("/api/users/me", { token: "not-a-jwt" })).status, 401);
    assert.equal((await api("/api/users/me", { token: state.rogueToken })).status, 401);

    const me = await api("/api/users/me", { token: tokens.buyer });
    assert.equal(me.status, 200);
    assert.equal(me.data.user.id, ids.buyer.toString());
    assert.equal(me.data.user.role, "user");
    assert.equal("password" in me.data.user, false);

    // Banned user token is rejected even though the JWT is valid.
    const banned = await api("/api/users/me", { token: tokens.banned });
    assert.equal(banned.status, 403);

    // Role is reloaded from MongoDB, not trusted from the token payload.
    const forgedRole = await tokenFor(ids.buyer, { role: "admin" });
    assert.equal((await api("/api/dashboard/admin", { token: forgedRole })).status, 403);
    assert.equal((await api("/api/dashboard/admin", { token: tokens.admin })).status, 200);

    // Expired token is rejected.
    const expired = await new SignJWT({ role: "admin" })
      .setProtectedHeader({ alg: "EdDSA", kid: "test-key" })
      .setIssuer(authUrl)
      .setAudience(authUrl)
      .setSubject(ids.buyer.toString())
      .setIssuedAt(Math.floor(Date.now() / 1000) - 7200)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 3600)
      .sign(privateKey);
    assert.equal((await api("/api/users/me", { token: expired })).status, 401);

    const missing = await api("/api/does-not-exist");
    assert.equal(missing.status, 404);
    assert.equal(missing.data.success, false);

    const badJson = await api("/api/newsletter", { method: "POST", rawBody: "{bad json" });
    assert.equal(badJson.status, 400);
  });

  test("categories: admin CRUD, slug uniqueness and reference protection", async () => {
    const { tokens } = state;

    const body = { name: "Test Electronics", description: "Phones and gadgets", image: "" };
    assert.equal((await api("/api/categories", { method: "POST", body })).status, 401);
    assert.equal((await api("/api/categories", { method: "POST", token: tokens.buyer, body })).status, 403);
    assert.equal((await api("/api/categories", { method: "POST", token: tokens.seller, body })).status, 403);

    const created = await api("/api/categories", { method: "POST", token: tokens.admin, body });
    assert.equal(created.status, 201);
    assert.equal(created.data.category.slug, "test-electronics");
    state.categoryId = created.data.category._id;

    const duplicate = await api("/api/categories", { method: "POST", token: tokens.admin, body });
    assert.equal(duplicate.status, 409);

    const second = await api("/api/categories", {
      method: "POST",
      token: tokens.admin,
      body: { name: "Test Books", description: "Books", isActive: true },
    });
    assert.equal(second.status, 201);
    state.secondCategoryId = second.data.category._id;

    const invalid = await api("/api/categories", { method: "POST", token: tokens.admin, body: { name: "!!!" } });
    assert.equal(invalid.status, 400);

    const publicList = await api("/api/categories");
    assert.equal(publicList.status, 200);
    assert.ok(publicList.data.categories.some((c) => c._id === state.categoryId && c.listingCount === 0));

    const all = await api("/api/categories/admin/all", { token: tokens.admin });
    assert.equal(all.status, 200);
    assert.equal(all.data.categories.length, 2);
    assert.equal((await api("/api/categories/admin/all", { token: tokens.buyer })).status, 403);

    const patched = await api(`/api/categories/${state.secondCategoryId}`, {
      method: "PATCH",
      token: tokens.admin,
      body: { name: "Test Novels", description: "Fiction books" },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.data.category.slug, "test-novels");

    const renamedToExisting = await api(`/api/categories/${state.secondCategoryId}`, {
      method: "PATCH",
      token: tokens.admin,
      body: { name: "Test Electronics" },
    });
    assert.equal(renamedToExisting.status, 409);

    const removed = await api(`/api/categories/${state.secondCategoryId}`, { method: "DELETE", token: tokens.admin });
    assert.equal(removed.status, 200);
    assert.equal((await api(`/api/categories/${state.secondCategoryId}`, { method: "DELETE", token: tokens.admin })).status, 404);
  });

  test("seller applications: submit, admin review, role promotion and rejection", async () => {
    const { ids, tokens } = state;

    const payload = {
      businessName: "Applicant Store",
      businessDescription: "We sell verified used electronics in Dhaka.",
      nidOrDocument: "https://example.com/nid.png",
    };

    assert.equal((await api("/api/seller-applications", { method: "POST", body: payload })).status, 401);
    assert.equal((await api("/api/seller-applications", { method: "POST", token: tokens.admin, body: payload })).status, 400);

    const submitted = await api("/api/seller-applications", { method: "POST", token: tokens.applicant, body: payload });
    assert.equal(submitted.status, 201);
    assert.equal(submitted.data.application.status, "pending");
    state.applicationId = submitted.data.application._id;

    // Second pending application by the same user is blocked.
    assert.equal((await api("/api/seller-applications", { method: "POST", token: tokens.applicant, body: payload })).status, 409);

    const myApps = await api("/api/seller-applications/me", { token: tokens.applicant });
    assert.equal(myApps.status, 200);
    assert.equal(myApps.data.applications.length, 1);

    assert.equal((await api("/api/seller-applications", { token: tokens.buyer })).status, 403);
    const pendingList = await api("/api/seller-applications?status=pending", { token: tokens.admin });
    assert.equal(pendingList.status, 200);
    assert.ok(pendingList.data.applications.some((a) => a._id === state.applicationId && a.user?.email === "applicant@test.local"));

    const invalidReview = await api(`/api/seller-applications/${state.applicationId}/review`, {
      method: "PATCH",
      token: tokens.admin,
      body: { status: "maybe" },
    });
    assert.equal(invalidReview.status, 400);

    const approved = await api(`/api/seller-applications/${state.applicationId}/review`, {
      method: "PATCH",
      token: tokens.admin,
      body: { status: "approved", reviewNote: "Documents verified" },
    });
    assert.equal(approved.status, 200);
    assert.equal(approved.data.application.status, "approved");

    const applicantUser = await api("/api/users/me", { token: tokens.applicant });
    assert.equal(applicantUser.data.user.role, "seller");
    assert.equal(applicantUser.data.user.sellerStatus, "approved");
    assert.equal(applicantUser.data.user.businessName, "Applicant Store");

    const secondReview = await api(`/api/seller-applications/${state.applicationId}/review`, {
      method: "PATCH",
      token: tokens.admin,
      body: { status: "rejected" },
    });
    assert.equal(secondReview.status, 409);

    // Approved sellers cannot apply again.
    assert.equal((await api("/api/seller-applications", { method: "POST", token: tokens.applicant, body: payload })).status, 409);

    // Rejection path keeps role user and records the note.
    const secondApp = await api("/api/seller-applications", { method: "POST", token: tokens.applicant2, body: payload });
    assert.equal(secondApp.status, 201);
    const rejected = await api(`/api/seller-applications/${secondApp.data.application._id}/review`, {
      method: "PATCH",
      token: tokens.admin,
      body: { status: "rejected", reviewNote: "Document was blurry" },
    });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.data.application.reviewNote, "Document was blurry");
    const rejectedUser = await api("/api/users/me", { token: tokens.applicant2 });
    assert.equal(rejectedUser.data.user.role, "user");
    assert.equal(rejectedUser.data.user.sellerStatus, "rejected");

    // Re-applying after rejection puts the account back into pending review.
    const reapplied = await api("/api/seller-applications", { method: "POST", token: tokens.applicant2, body: payload });
    assert.equal(reapplied.status, 201);
    const reappliedUser = await api("/api/users/me", { token: tokens.applicant2 });
    assert.equal(reappliedUser.data.user.sellerStatus, "pending");
  });

  test("listings: approval workflow, ownership, search, feature and soft delete", async () => {
    const { ids, tokens } = state;
    const payload = {
      title: "Test Phone Alpha",
      description: "A complete test listing description with enough characters.",
      price: 2000,
      categoryId: state.categoryId,
      condition: "used",
      location: "Dhanmondi, Dhaka",
      images: ["https://example.com/phone.jpg"],
    };

    // Only approved sellers may create listings.
    assert.equal((await api("/api/listings", { method: "POST", token: tokens.pendingSeller, body: payload })).status, 403);
    assert.equal((await api("/api/listings", { method: "POST", token: tokens.buyer, body: payload })).status, 403);
    assert.equal((await api("/api/listings", { method: "POST", token: tokens.admin, body: payload })).status, 403);

    // Validation.
    assert.equal((await api("/api/listings", { method: "POST", token: tokens.seller, body: { ...payload, images: [] } })).status, 400);
    assert.equal((await api("/api/listings", { method: "POST", token: tokens.seller, body: { ...payload, title: "ab" } })).status, 400);
    assert.equal((await api("/api/listings", { method: "POST", token: tokens.seller, body: { ...payload, price: -5 } })).status, 400);
    assert.equal((await api("/api/listings", { method: "POST", token: tokens.seller, body: { ...payload, images: ["javascript:alert(1)"] } })).status, 400);
    assert.equal((await api("/api/listings", { method: "POST", token: tokens.seller, body: { ...payload, categoryId: new ObjectId().toString() } })).status, 400);

    const created = await api("/api/listings", { method: "POST", token: tokens.seller, body: payload });
    assert.equal(created.status, 201);
    assert.equal(created.data.listing.status, "pending");
    state.listingId = created.data.listing._id;

    // Pending listings are private.
    assert.equal((await api(`/api/listings/${state.listingId}`)).status, 404);
    assert.equal((await api(`/api/listings/${state.listingId}`, { token: tokens.buyer })).status, 404);
    const ownerView = await api(`/api/listings/${state.listingId}`, { token: tokens.seller });
    assert.equal(ownerView.status, 200);
    assert.equal(ownerView.data.listing.status, "pending");

    // Only the owner can edit, and edits go back to review.
    const otherSellerEdit = await api(`/api/listings/${state.listingId}`, {
      method: "PATCH",
      token: tokens.seller2,
      body: { price: 100 },
    });
    assert.equal(otherSellerEdit.status, 403);
    const buyerEdit = await api(`/api/listings/${state.listingId}`, { method: "PATCH", token: tokens.buyer, body: { price: 100 } });
    assert.equal(buyerEdit.status, 403);
    const edited = await api(`/api/listings/${state.listingId}`, {
      method: "PATCH",
      token: tokens.seller,
      body: { price: 1500, title: "Test Phone Alpha" },
    });
    assert.equal(edited.status, 200);
    assert.equal(edited.data.listing.price, 1500);
    assert.equal(edited.data.listing.status, "pending");

    // Admin moderation.
    assert.equal((await api(`/api/listings/${state.listingId}/status`, { method: "PATCH", token: tokens.seller, body: { status: "active" } })).status, 403);
    assert.equal((await api(`/api/listings/${state.listingId}/status`, { method: "PATCH", token: tokens.admin, body: { status: "sold" } })).status, 400);
    const approve = await api(`/api/listings/${state.listingId}/status`, { method: "PATCH", token: tokens.admin, body: { status: "active" } });
    assert.equal(approve.status, 200);
    assert.equal(approve.data.listing.status, "active");

    // Public view now works and increments the view counter.
    const firstView = await api(`/api/listings/${state.listingId}`);
    assert.equal(firstView.status, 200);
    assert.equal(firstView.data.listing.seller.businessName, "Seller Store");
    assert.equal(firstView.data.listing.categoryName, "Test Electronics");
    const secondView = await api(`/api/listings/${state.listingId}`);
    assert.equal(secondView.data.listing.views, firstView.data.listing.views + 1);

    // Editing an approved listing sends it back to review until re-approved.
    const reEdited = await api(`/api/listings/${state.listingId}`, { method: "PATCH", token: tokens.seller, body: { price: 1500 } });
    assert.equal(reEdited.status, 200);
    assert.equal(reEdited.data.listing.status, "pending");
    assert.equal((await api(`/api/listings/${state.listingId}`)).status, 404);
    const reApproved = await api(`/api/listings/${state.listingId}/status`, { method: "PATCH", token: tokens.admin, body: { status: "active" } });
    assert.equal(reApproved.status, 200);

    // Search, filter, sort, pagination.
    const search = await api(
      `/api/listings?search=${encodeURIComponent("Test Phone")}&condition=used&minPrice=1000&maxPrice=2000&sort=price_asc&page=1&limit=5`,
    );
    assert.equal(search.status, 200);
    assert.ok(search.data.listings.some((l) => l._id === state.listingId));
    assert.equal(search.data.pagination.pageSize, 5);
    const tooCheap = await api("/api/listings?maxPrice=100");
    assert.equal(tooCheap.data.listings.length, 0);
    const byCategory = await api("/api/listings?category=test-electronics");
    assert.ok(byCategory.data.listings.some((l) => l._id === state.listingId));
    assert.equal((await api("/api/listings?condition=broken")).status, 400);
    assert.equal((await api("/api/listings/not-an-id")).status, 400);

    // Featured toggle.
    assert.equal((await api(`/api/listings/${state.listingId}/feature`, { method: "PATCH", token: tokens.buyer, body: { isFeatured: true } })).status, 403);
    const featured = await api(`/api/listings/${state.listingId}/feature`, { method: "PATCH", token: tokens.admin, body: { isFeatured: true } });
    assert.equal(featured.status, 200);
    assert.equal(featured.data.listing.isFeatured, true);
    const featuredOnly = await api("/api/listings?featured=true");
    assert.ok(featuredOnly.data.listings.every((l) => l.isFeatured === true));

    // Reject flow with reason + soft delete.
    const rejectCandidate = await api("/api/listings", { method: "POST", token: tokens.seller2, body: { ...payload, title: "Rejected Item" } });
    assert.equal(rejectCandidate.status, 201);
    const rejectId = rejectCandidate.data.listing._id;
    assert.equal((await api(`/api/listings/${rejectId}/feature`, { method: "PATCH", token: tokens.admin, body: { isFeatured: true } })).status, 400);
    const rejected = await api(`/api/listings/${rejectId}/status`, {
      method: "PATCH",
      token: tokens.admin,
      body: { status: "rejected", rejectionReason: "Photo does not match the product" },
    });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.data.listing.status, "rejected");
    assert.equal((await api(`/api/listings/${rejectId}`)).status, 404);
    assert.equal((await api(`/api/listings/${rejectId}`, { token: tokens.seller2 })).status, 200);

    // Another seller cannot delete it; owner soft-deletes it.
    assert.equal((await api(`/api/listings/${rejectId}`, { method: "DELETE", token: tokens.seller })).status, 403);
    assert.equal((await api(`/api/listings/${rejectId}`, { method: "DELETE", token: tokens.buyer })).status, 403);
    const deleted = await api(`/api/listings/${rejectId}`, { method: "DELETE", token: tokens.seller2 });
    assert.equal(deleted.status, 200);
    const stored = await getDB().collection("listings").findOne({ _id: new ObjectId(rejectId) });
    assert.equal(stored.deleted, true);
    assert.equal((await api(`/api/listings/${rejectId}`, { token: tokens.seller2 })).status, 404);
    const adminAll = await api("/api/listings/admin/all?status=rejected", { token: tokens.admin });
    assert.equal(adminAll.data.listings.some((l) => l._id === rejectId), false);
    assert.equal((await api("/api/listings/admin/all", { token: tokens.seller })).status, 403);

    // Category in use cannot be deleted.
    assert.equal((await api(`/api/categories/${state.categoryId}`, { method: "DELETE", token: tokens.admin })).status, 409);

    // Seller's own listing list.
    const sellerList = await api("/api/listings/seller/my", { token: tokens.seller });
    assert.equal(sellerList.status, 200);
    assert.ok(sellerList.data.listings.some((l) => l._id === state.listingId));
    assert.equal((await api("/api/listings/seller/my", { token: tokens.buyer })).status, 403);
  });

  test("users: profile self-service, admin management and bans", async () => {
    const { ids, tokens } = state;
    const db = getDB();

    const updated = await api("/api/users/me", {
      method: "PATCH",
      token: tokens.buyer,
      body: { name: "Buyer One", phone: "+8801700000000", role: "admin", isBanned: true },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.user.name, "Buyer One");
    assert.equal(updated.data.user.role, "user");
    assert.equal(updated.data.user.isBanned, false);
    assert.equal((await api("/api/users/me", { method: "PATCH", token: tokens.buyer, body: { name: "A" } })).status, 400);
    assert.equal((await api("/api/users/me", { method: "PATCH", token: tokens.buyer, body: {} })).status, 400);

    assert.equal((await api("/api/users", { token: tokens.buyer })).status, 403);
    const users = await api("/api/users?search=Buyer&role=user", { token: tokens.admin });
    assert.equal(users.status, 200);
    assert.ok(users.data.users.some((u) => u.id === ids.buyer.toString()));

    // Promote a pending seller (only admins, never admins themselves).
    assert.equal((await api(`/api/users/${ids.pendingSeller}/promote`, { method: "PATCH", token: tokens.admin })).status, 200);
    const promoted = await api("/api/users/me", { token: tokens.pendingSeller });
    assert.equal(promoted.data.user.role, "seller");
    assert.equal(promoted.data.user.sellerStatus, "approved");
    assert.equal((await api(`/api/users/${ids.admin}/promote`, { method: "PATCH", token: tokens.admin })).status, 400);
    assert.equal((await api(`/api/users/${ids.applicant}/promote`, { method: "PATCH", token: tokens.admin })).status, 400);

    // Bans: guards and effect.
    assert.equal((await api(`/api/users/${ids.admin}/ban`, { method: "PATCH", token: tokens.admin, body: { isBanned: true } })).status, 400);
    assert.equal((await api(`/api/users/${ids.temp}/ban`, { method: "PATCH", token: tokens.buyer, body: { isBanned: true } })).status, 403);
    const ban = await api(`/api/users/${ids.temp}/ban`, { method: "PATCH", token: tokens.admin, body: { isBanned: true } });
    assert.equal(ban.status, 200);
    assert.equal(ban.data.user.isBanned, true);
    assert.equal((await api("/api/users/me", { token: tokens.temp })).status, 403);
    const unban = await api(`/api/users/${ids.temp}/ban`, { method: "PATCH", token: tokens.admin, body: { isBanned: false } });
    assert.equal(unban.status, 200);
    assert.equal((await api("/api/users/me", { token: tokens.temp })).status, 200);

    // Single user lookup for admins.
    const single = await api(`/api/users/${ids.buyer}`, { token: tokens.admin });
    assert.equal(single.status, 200);
    assert.equal(single.data.user.email, "buyer@test.local");
    assert.ok(await db.collection("user").findOne({ _id: ids.buyer }));
  });

  test("wishlist, uploads, newsletter and contact", async () => {
    const { tokens } = state;

    assert.equal((await api("/api/wishlist")).status, 401);
    assert.equal((await api(`/api/wishlist/${state.listingId}`, { method: "POST", token: tokens.buyer })).status, 200);
    // Adding twice is idempotent.
    assert.equal((await api(`/api/wishlist/${state.listingId}`, { method: "POST", token: tokens.buyer })).status, 200);
    const list = await api("/api/wishlist", { token: tokens.buyer });
    assert.equal(list.status, 200);
    assert.deepEqual(list.data.listings.map((l) => l._id), [state.listingId]);
    const notActive = await api(`/api/wishlist/${new ObjectId()}`, { method: "POST", token: tokens.buyer });
    assert.equal(notActive.status, 404);
    assert.equal((await api(`/api/wishlist/${state.listingId}`, { method: "DELETE", token: tokens.buyer })).status, 200);
    assert.equal((await api("/api/wishlist", { token: tokens.buyer })).data.listings.length, 0);

    // Upload without IMGBB_API_KEY returns a clear, stable error code.
    assert.equal((await api("/api/uploads", { method: "POST", body: { image: "abc" } })).status, 401);
    const upload = await api("/api/uploads", { method: "POST", token: tokens.buyer, body: { image: "data:image/png;base64,iVBORw0KGgo=" } });
    assert.equal(upload.status, 503);
    assert.equal(upload.data.code, "IMGBB_NOT_CONFIGURED");

    const email = `news-${Date.now()}@example.com`;
    assert.equal((await api("/api/newsletter", { method: "POST", body: { email: "not-an-email" } })).status, 400);
    assert.equal((await api("/api/newsletter", { method: "POST", body: { email } })).status, 201);
    const duplicate = await api("/api/newsletter", { method: "POST", body: { email: email.toUpperCase() } });
    assert.equal(duplicate.status, 200);
    assert.equal(await getDB().collection("newsletterSubscribers").countDocuments({ email }), 1);

    assert.equal((await api("/api/contact", { method: "POST", body: { name: "A", email: "a@b.co", subject: "Hi", message: "short" } })).status, 400);
    const contact = await api("/api/contact", {
      method: "POST",
      body: { name: "Test Person", email: "person@example.com", subject: "Question", message: "I have a question about my order." },
    });
    assert.equal(contact.status, 201);
    assert.equal(await getDB().collection("contactMessages").countDocuments({ email: "person@example.com" }), 1);
  });

  test("checkout and verification input validation (no Stripe network calls)", async () => {
    const { tokens } = state;
    const shippingAddress = { fullName: "Buyer One", phone: "+8801711111111", address: "House 1, Road 2, Dhanmondi", city: "Dhaka" };

    assert.equal((await api("/api/payments/checkout", { method: "POST", body: { listingId: state.listingId } })).status, 401);
    assert.equal((await api("/api/payments/checkout", { method: "POST", token: tokens.admin, body: { listingId: state.listingId, shippingAddress } })).status, 403);
    assert.equal((await api("/api/payments/checkout", { method: "POST", token: tokens.buyer, body: { listingId: "bad", shippingAddress } })).status, 400);
    assert.equal((await api("/api/payments/checkout", { method: "POST", token: tokens.buyer, body: { listingId: new ObjectId().toString(), shippingAddress } })).status, 404);
    assert.equal((await api("/api/payments/checkout", { method: "POST", token: tokens.buyer, body: { listingId: state.listingId, shippingAddress, quantity: 2 } })).status, 400);
    // Address validation happens after the listing lookup, so use the real listing.
    const shortAddress = await api("/api/payments/checkout", {
      method: "POST",
      token: tokens.buyer,
      body: { listingId: state.listingId, shippingAddress: { address: "abc" } },
    });
    assert.equal(shortAddress.status, 400);
    // A seller cannot buy their own listing.
    const ownListing = await api("/api/payments/checkout", {
      method: "POST",
      token: tokens.seller,
      body: { listingId: state.listingId, shippingAddress },
    });
    assert.equal(ownListing.status, 400);
    assert.match(ownListing.data.message, /own listing/i);

    // Verification guards.
    assert.equal((await api("/api/payments/checkout-verify", { method: "POST", body: { sessionId: "cs_test_abc" } })).status, 401);
    assert.equal((await api("/api/payments/checkout-verify", { method: "POST", token: tokens.buyer, body: {} })).status, 400);
    assert.equal((await api("/api/payments/checkout-verify", { method: "POST", token: tokens.buyer, body: { sessionId: "pi_123" } })).status, 400);
    // Session mode must match the configured Stripe key mode.
    const modeMismatch = await api("/api/payments/checkout-verify", { method: "POST", token: tokens.buyer, body: { sessionId: "cs_live_abc123" } });
    assert.equal(modeMismatch.status, 400);
    assert.match(modeMismatch.data.message, /mode mismatch/i);

    // Cancelling an unknown session is a 404 without contacting Stripe.
    assert.equal((await api("/api/payments/checkout-cancel", { method: "POST", token: tokens.buyer, body: { sessionId: "cs_test_unknown123" } })).status, 404);
    assert.equal((await api("/api/payments/status/not-an-id", { token: tokens.buyer })).status, 400);
    assert.equal((await api(`/api/payments/status/${new ObjectId()}`, { token: tokens.buyer })).status, 404);
  });

  test("finalizePayment is idempotent and keeps payment, order and listing in sync", async () => {
    const { ids } = state;
    const db = getDB();
    const listingId = new ObjectId();
    const orderId = new ObjectId();
    const paymentId = new ObjectId();
    const sessionId = `cs_test_finalize_${Date.now()}`;
    const paymentIntent = `pi_test_finalize_${Date.now()}`;

    await db.collection("listings").insertOne({
      _id: listingId,
      title: "Finalize Phone",
      description: "Listing used to test payment finalization.",
      images: ["https://example.com/finalize.jpg"],
      price: 2500,
      categoryId: new ObjectId(state.categoryId),
      condition: "used",
      location: "Dhaka",
      sellerId: ids.seller,
      status: "active",
      views: 0,
      reservedOrderId: orderId,
      reservedUntil: new Date(Date.now() + 30 * 60 * 1000),
      createdAt: new Date(),
      updatedAt: new Date(),
      deleted: false,
    });
    await db.collection("orders").insertOne({
      _id: orderId,
      buyerId: ids.buyer2,
      sellerId: ids.seller,
      listingId,
      amount: 2500,
      currency: "bdt",
      status: "pending",
      paymentStatus: "unpaid",
      shippingAddress: { fullName: "Buyer Two", phone: "+8801711111111", address: "House 10, Road 5, Dhanmondi", city: "Dhaka" },
      listingSnapshot: { title: "Finalize Phone", image: "https://example.com/finalize.jpg", price: 2500, condition: "used", location: "Dhaka" },
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.collection("payments").insertOne({
      _id: paymentId,
      orderId,
      userId: ids.buyer2,
      buyerId: ids.buyer2,
      sellerId: ids.seller,
      listingId,
      amount: 2500,
      currency: "bdt",
      method: "stripe",
      status: "pending",
      paymentStatus: "pending",
      sessionId,
      checkoutUrl: "https://checkout.stripe.com/test",
      transactionId: null,
      paymentIntentId: null,
      customerEmail: "buyer2@test.local",
      paymentDate: null,
      gatewayResponse: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    state.orderId = orderId.toString();
    state.finalizeListingId = listingId.toString();
    state.finalizeSessionId = sessionId;

    const session = {
      id: sessionId,
      object: "checkout.session",
      status: "complete",
      payment_status: "paid",
      amount_total: toStripeAmount(2500, "bdt"),
      currency: "bdt",
      customer_email: "buyer2@test.local",
      payment_intent: paymentIntent,
      metadata: {
        userId: ids.buyer2.toString(),
        orderId: orderId.toString(),
        listingId: listingId.toString(),
        sellerId: ids.seller.toString(),
        amount: String(toStripeAmount(2500, "bdt")),
        currency: "bdt",
      },
    };
    const paymentBefore = await db.collection("payments").findOne({ _id: paymentId });

    const first = await finalizePayment(session, paymentBefore);
    assert.equal(first.payment.status, "paid");
    assert.equal(first.payment.paymentIntentId, paymentIntent);
    assert.equal(first.payment.transactionId, paymentIntent);
    assert.equal(first.order.paymentStatus, "paid");
    assert.equal(first.order.status, "confirmed");

    const listing = await db.collection("listings").findOne({ _id: listingId });
    assert.equal(listing.status, "sold");
    assert.equal(listing.soldTo.toString(), ids.buyer2.toString());
    assert.equal(listing.reservedOrderId, null);
    assert.equal(listing.reservedUntil, null);

    const buyerNote = () => db.collection("notifications").countDocuments({ userId: ids.buyer2, title: "Payment successful" });
    const sellerNote = () => db.collection("notifications").countDocuments({ userId: ids.seller, title: "New paid order received" });
    assert.equal(await buyerNote(), 1);
    assert.equal(await sellerNote(), 1);

    // Second call (e.g. page reload / repeat verification) changes nothing.
    const paymentPaid = await db.collection("payments").findOne({ _id: paymentId });
    const second = await finalizePayment(session, paymentPaid);
    assert.equal(second.payment.status, "paid");
    assert.equal(second.order.status, "confirmed");
    assert.equal(await db.collection("payments").countDocuments({ orderId }), 1);
    assert.equal(await db.collection("orders").countDocuments({ listingId }), 1);
    assert.equal(await buyerNote(), 1);
    assert.equal(await sellerNote(), 1);

    // Replaying finalizePayment on a refunded payment must be rejected (409).
    const refundedPaymentDoc = { ...paymentPaid, status: "refunded", paymentStatus: "refunded" };
    await db.collection("payments").updateOne({ _id: paymentId }, { $set: { status: "refunded", paymentStatus: "refunded" } });
    await assert.rejects(
      () => finalizePayment(session, refundedPaymentDoc),
      (err) => err.status === 409,
    );
    await db.collection("payments").updateOne({ _id: paymentId }, { $set: { status: "paid", paymentStatus: "paid" } });
  });

  test("order lifecycle: access control, ship, deliver and cancel rules", async () => {
    const { ids, tokens } = state;
    const db = getDB();
    const orderId = state.orderId;

    // Only buyer and seller (and admins) can view the order.
    assert.equal((await api(`/api/orders/${orderId}`)).status, 401);
    assert.equal((await api(`/api/orders/${orderId}`, { token: tokens.buyer })).status, 403);
    assert.equal((await api(`/api/orders/${orderId}`, { token: tokens.seller2 })).status, 403);
    const asBuyer = await api(`/api/orders/${orderId}`, { token: tokens.buyer2 });
    assert.equal(asBuyer.status, 200);
    assert.equal(asBuyer.data.order.listing.title, "Finalize Phone");
    assert.equal(asBuyer.data.payment.status, "paid");
    assert.equal(asBuyer.data.review, null);
    assert.equal((await api(`/api/orders/${orderId}`, { token: tokens.seller })).status, 200);
    assert.equal((await api(`/api/orders/${orderId}`, { token: tokens.admin })).status, 200);

    // Invalid transitions and role checks.
    const buyerShip = await api(`/api/orders/${orderId}/status`, { method: "PATCH", token: tokens.buyer2, body: { status: "shipped" } });
    assert.equal(buyerShip.status, 403);
    const sellerDeliver = await api(`/api/orders/${orderId}/status`, { method: "PATCH", token: tokens.seller, body: { status: "delivered" } });
    assert.equal(sellerDeliver.status, 403);
    const earlyDeliver = await api(`/api/orders/${orderId}/status`, { method: "PATCH", token: tokens.buyer2, body: { status: "delivered" } });
    assert.equal(earlyDeliver.status, 409);
    const paidCancel = await api(`/api/orders/${orderId}/status`, { method: "PATCH", token: tokens.buyer2, body: { status: "cancelled" } });
    assert.equal(paidCancel.status, 409);
    const badStatus = await api(`/api/orders/${orderId}/status`, { method: "PATCH", token: tokens.seller, body: { status: "refunded" } });
    assert.equal(badStatus.status, 400);

    // Seller ships, buyer confirms delivery.
    const shipped = await api(`/api/orders/${orderId}/status`, { method: "PATCH", token: tokens.seller, body: { status: "shipped" } });
    assert.equal(shipped.status, 200);
    assert.equal(shipped.data.order.status, "shipped");
    assert.equal((await api(`/api/orders/${orderId}/status`, { method: "PATCH", token: tokens.seller, body: { status: "shipped" } })).status, 409);
    const delivered = await api(`/api/orders/${orderId}/status`, { method: "PATCH", token: tokens.buyer2, body: { status: "delivered" } });
    assert.equal(delivered.status, 200);
    assert.equal(delivered.data.order.status, "delivered");
    assert.equal((await api(`/api/orders/${orderId}/status`, { method: "PATCH", token: tokens.buyer2, body: { status: "delivered" } })).status, 409);

    // Listing remains publicly viewable after being sold.
    const publicSold = await api(`/api/listings/${state.finalizeListingId}`);
    assert.equal(publicSold.status, 200);
    assert.equal(publicSold.data.listing.status, "sold");
    // Sold listings cannot be edited or deleted by the seller.
    assert.equal((await api(`/api/listings/${state.finalizeListingId}`, { method: "PATCH", token: tokens.seller, body: { price: 1 } })).status, 409);
    assert.equal((await api(`/api/listings/${state.finalizeListingId}`, { method: "DELETE", token: tokens.seller })).status, 409);

    // Unpaid pending order can be cancelled; paid/shipped cannot be edited by shipping.
    const pendingOrderId = new ObjectId();
    await db.collection("orders").insertOne({
      _id: pendingOrderId,
      buyerId: ids.buyer,
      sellerId: ids.seller,
      listingId: new ObjectId(state.listingId),
      amount: 1500,
      currency: "bdt",
      status: "pending",
      paymentStatus: "unpaid",
      listingSnapshot: { title: "Test Phone Alpha", price: 1500 },
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const shipUnpaid = await api(`/api/orders/${pendingOrderId}/status`, { method: "PATCH", token: tokens.seller, body: { status: "shipped" } });
    assert.equal(shipUnpaid.status, 409);
    const wrongBuyerCancel = await api(`/api/orders/${pendingOrderId}/status`, { method: "PATCH", token: tokens.buyer2, body: { status: "cancelled" } });
    assert.equal(wrongBuyerCancel.status, 403);
    const cancelled = await api(`/api/orders/${pendingOrderId}/status`, { method: "PATCH", token: tokens.buyer, body: { status: "cancelled" } });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.data.order.status, "cancelled");
    assert.equal((await api(`/api/orders/${pendingOrderId}/status`, { method: "PATCH", token: tokens.buyer, body: { status: "cancelled" } })).status, 409);

    // Order list endpoints enforce their audience and filters.
    const myOrders = await api("/api/orders/my", { token: tokens.buyer2 });
    assert.ok(myOrders.data.orders.some((o) => o._id === orderId));
    const buyerOneOrders = await api("/api/orders/my", { token: tokens.buyer });
    assert.equal(buyerOneOrders.data.orders.some((o) => o._id === orderId), false);
    assert.equal((await api("/api/orders/seller", { token: tokens.buyer2 })).status, 403);
    const sellerOrders = await api("/api/orders/seller?status=delivered", { token: tokens.seller });
    assert.ok(sellerOrders.data.orders.some((o) => o._id === orderId));
    assert.equal((await api("/api/orders/admin", { token: tokens.seller })).status, 403);
    const adminSearch = await api("/api/orders/admin?search=Finalize&status=delivered", { token: tokens.admin });
    assert.ok(adminSearch.data.orders.some((o) => o._id === orderId));
    const adminByEmail = await api("/api/orders/admin?search=buyer2@test.local", { token: tokens.admin });
    assert.ok(adminByEmail.data.orders.some((o) => o._id === orderId));
  });

  test("reviews: only the buyer of a delivered order, once", async () => {
    const { ids, tokens } = state;
    const orderId = state.orderId;

    assert.equal((await api("/api/reviews", { method: "POST", body: { orderId, rating: 5, comment: "Great" } })).status, 401);
    const sellerReview = await api("/api/reviews", { method: "POST", token: tokens.seller, body: { orderId, rating: 5, comment: "Great item" } });
    assert.equal(sellerReview.status, 403);
    const otherBuyer = await api("/api/reviews", { method: "POST", token: tokens.buyer, body: { orderId, rating: 5, comment: "Great item" } });
    assert.equal(otherBuyer.status, 403);
    assert.equal((await api("/api/reviews", { method: "POST", token: tokens.buyer2, body: { orderId, rating: 6, comment: "Great item" } })).status, 400);
    assert.equal((await api("/api/reviews", { method: "POST", token: tokens.buyer2, body: { orderId, rating: 5, comment: "x" } })).status, 400);
    assert.equal((await api("/api/reviews", { method: "POST", token: tokens.buyer2, body: { orderId: new ObjectId().toString(), rating: 5, comment: "Great item" } })).status, 404);

    const created = await api("/api/reviews", { method: "POST", token: tokens.buyer2, body: { orderId, rating: 5, comment: "Item exactly as described." } });
    assert.equal(created.status, 201);
    state.reviewId = created.data.review._id;
    const duplicate = await api("/api/reviews", { method: "POST", token: tokens.buyer2, body: { orderId, rating: 4, comment: "Second attempt" } });
    assert.equal(duplicate.status, 409);

    const forListing = await api(`/api/reviews/listing/${state.finalizeListingId}`);
    assert.equal(forListing.status, 200);
    assert.equal(forListing.data.reviews.length, 1);
    assert.equal(forListing.data.reviews[0].reviewer.name, "Buyer Two");
    assert.equal(forListing.data.reviews[0].comment, "Item exactly as described.");
    assert.equal((await api(`/api/reviews/listing/${state.listingId}`)).data.reviews.length, 0);

    const myReviews = await api("/api/reviews/my", { token: tokens.buyer2 });
    assert.equal(myReviews.data.reviews.length, 1);
    assert.equal(myReviews.data.reviews[0].listing.title, "Finalize Phone");

    assert.equal((await api("/api/reviews", { token: tokens.buyer2 })).status, 403);
    const adminReviews = await api("/api/reviews", { token: tokens.admin });
    assert.equal(adminReviews.status, 200);
    assert.ok(adminReviews.data.reviews.some((r) => r._id === state.reviewId && r.reviewer.email === "buyer2@test.local"));

    const orderWithReview = await api(`/api/orders/${orderId}`, { token: tokens.buyer2 });
    assert.equal(orderWithReview.data.review.rating, 5);

    assert.equal((await api(`/api/reviews/${state.reviewId}`, { method: "DELETE", token: tokens.seller })).status, 403);
    const removed = await api(`/api/reviews/${state.reviewId}`, { method: "DELETE", token: tokens.admin });
    assert.equal(removed.status, 200);
    assert.equal((await api(`/api/reviews/${state.reviewId}`, { method: "DELETE", token: tokens.admin })).status, 404);
    assert.equal(await getDB().collection("reviews").countDocuments({ orderId: new ObjectId(orderId) }), 0);

    // Sanity check: the seeded users are real and serialized safely.
    const dbUser = await getDB().collection("user").findOne({ _id: ids.buyer2 });
    assert.equal(serializeUser(dbUser).email, "buyer2@test.local");
  });

  test("payments and orders: listing, access control and refund guards", async () => {
    const { ids, tokens } = state;
    const db = getDB();
    const orderId = state.orderId;

    const buyerPayments = await api("/api/payments/my", { token: tokens.buyer2 });
    assert.equal(buyerPayments.status, 200);
    assert.equal(buyerPayments.data.payments.length, 1);
    const payment = buyerPayments.data.payments[0];
    assert.equal(payment.orderId, orderId);
    assert.equal(payment.status, "paid");
    assert.equal(payment.order.listingTitle, "Finalize Phone");
    assert.equal(payment.buyer.email, "buyer2@test.local");
    assert.ok(payment.sessionId.startsWith("cs_test_finalize_"));

    assert.equal((await api("/api/payments/my", { token: tokens.buyer })).data.payments.length, 0);
    assert.equal((await api("/api/payments/seller", { token: tokens.buyer2 })).status, 403);
    const sellerPayments = await api("/api/payments/seller", { token: tokens.seller });
    assert.equal(sellerPayments.status, 200);
    assert.ok(sellerPayments.data.payments.some((p) => p.orderId === orderId));
    assert.equal((await api("/api/payments", { token: tokens.seller })).status, 403);
    const allPayments = await api(`/api/payments?search=${encodeURIComponent("buyer2@test.local")}&status=paid`, { token: tokens.admin });
    assert.equal(allPayments.status, 200);
    assert.ok(allPayments.data.payments.some((p) => p.orderId === orderId));
    assert.equal((await api("/api/payments?status=unknown", { token: tokens.admin })).status, 400);
    assert.equal((await api("/api/payments/my?status=unknown", { token: tokens.buyer2 })).status, 400);
    assert.equal((await api("/api/payments/seller?status=unknown", { token: tokens.seller })).status, 400);

    // Payment status sync for a paid order is a read-only no-op (no Stripe call).
    const statusSync = await api(`/api/payments/status/${orderId}`, { token: tokens.buyer2 });
    assert.equal(statusSync.status, 200);
    assert.equal(statusSync.data.payment.status, "paid");
    // Other users cannot read the payment status of an order.
    assert.equal((await api(`/api/payments/status/${orderId}`, { token: tokens.buyer })).status, 403);

    // Refund guards: non-admin denied, unpaid denied, missing Stripe reference denied.
    assert.equal((await api(`/api/orders/${orderId}/refund`, { method: "PATCH", token: tokens.buyer2 })).status, 403);
    const unpaidOrderId = new ObjectId();
    await db.collection("orders").insertOne({
      _id: unpaidOrderId,
      buyerId: ids.buyer,
      sellerId: ids.seller,
      listingId: new ObjectId(state.listingId),
      amount: 100,
      currency: "bdt",
      status: "confirmed",
      paymentStatus: "unpaid",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    assert.equal((await api(`/api/orders/${unpaidOrderId}/refund`, { method: "PATCH", token: tokens.admin })).status, 409);

    // Use seller2 and a non-paid payment so the main seller's revenue stats stay clean.
    const noIntentOrderId = new ObjectId();
    await db.collection("orders").insertOne({
      _id: noIntentOrderId,
      buyerId: ids.buyer,
      sellerId: ids.seller2,
      listingId: new ObjectId(state.listingId),
      amount: 200,
      currency: "bdt",
      status: "confirmed",
      paymentStatus: "paid",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.collection("payments").insertOne({
      orderId: noIntentOrderId,
      userId: ids.buyer,
      buyerId: ids.buyer,
      sellerId: ids.seller2,
      listingId: new ObjectId(state.listingId),
      amount: 200,
      currency: "bdt",
      status: "pending",
      paymentStatus: "pending",
      paymentIntentId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const noIntentRefund = await api(`/api/orders/${noIntentOrderId}/refund`, { method: "PATCH", token: tokens.admin });
    assert.equal(noIntentRefund.status, 409);
    assert.match(noIntentRefund.data.message, /payment reference/i);
    // The failed refund attempt must not change the order or payment.
    assert.equal((await db.collection("orders").findOne({ _id: noIntentOrderId })).status, "confirmed");
    assert.equal((await db.collection("payments").findOne({ orderId: noIntentOrderId })).status, "pending");
  });

  test("dashboards reflect real orders, revenue and status", async () => {
    const { tokens } = state;

    assert.equal((await api("/api/dashboard/admin")).status, 401);
    assert.equal((await api("/api/dashboard/admin", { token: tokens.buyer })).status, 403);
    const admin = await api("/api/dashboard/admin", { token: tokens.admin });
    assert.equal(admin.status, 200);
    assert.ok(admin.data.stats.totalUsers >= 10);
    assert.ok(admin.data.stats.totalListings >= 1);
    // Only the paid order (2500) counts toward revenue.
    assert.equal(admin.data.stats.totalRevenue, 2500);
    assert.equal(admin.data.stats.paidTransactions, 1);
    assert.ok(Array.isArray(admin.data.monthlyOrders));
    assert.ok(Array.isArray(admin.data.popularCategories));
    assert.ok(Array.isArray(admin.data.sellerApprovalTrends));

    assert.equal((await api("/api/dashboard/seller", { token: tokens.buyer })).status, 403);
    const seller = await api("/api/dashboard/seller", { token: tokens.seller });
    assert.equal(seller.status, 200);
    assert.equal(seller.data.stats.revenue, 2500);
    assert.equal(seller.data.stats.totalSales, 1);
    assert.ok(seller.data.stats.activeListings >= 1);
    assert.ok(seller.data.stats.soldListings >= 1);
    assert.ok(seller.data.recentOrders.some((o) => o._id === state.orderId));

    const buyer = await api("/api/dashboard/user", { token: tokens.buyer2 });
    assert.equal(buyer.status, 200);
    assert.equal(buyer.data.stats.totalAmountSpent, 2500);
    assert.equal(buyer.data.stats.totalOrders, 1);
    assert.equal(buyer.data.user.email, "buyer2@test.local");
    assert.ok(buyer.data.recentOrders.some((o) => o._id === state.orderId));
  });

  test("AI assistant falls back to database search without GEMINI_API_KEY", async () => {
    const status = await api("/api/ai/status");
    assert.equal(status.status, 200);
    assert.equal(status.data.configured, false);

    const result = await api("/api/ai/assistant", { method: "POST", body: { message: "I need a phone under 2000 taka" } });
    assert.equal(result.status, 200);
    assert.equal(result.data.source, "fallback");
    assert.equal(result.data.mode, "marketplace");
    assert.equal(typeof result.data.reply, "string");
    assert.ok(result.data.reply.length > 0);
    assert.ok(Array.isArray(result.data.listings));
    assert.ok(result.data.listings.some((l) => l._id === state.listingId));
    const matchedListing = result.data.listings.find((l) => l._id === state.listingId);
    assert.ok(Array.isArray(matchedListing.images) && matchedListing.images.length > 0);
    // Sold listings are never recommended.
    assert.equal(result.data.listings.some((l) => l._id === state.finalizeListingId), false);
    assert.ok(result.data.listings.every((l) => l.price <= 2000));
    assert.ok(Array.isArray(result.data.listingIds));
    assert.deepEqual(result.data.listingIds, result.data.listings.map((l) => l._id));
    assert.equal(result.data.errorCode, undefined);
    assert.equal(result.data.notice, undefined);
    assert.ok(Array.isArray(result.data.faqs));
    assert.equal(result.data.faqs.length, 0);

    // Marketplace questions are answered from the grounded FAQ, not invented listings.
    const faq = await api("/api/ai/assistant", {
      method: "POST",
      body: { message: "How do I get a refund for a paid order?" },
    });
    assert.equal(faq.status, 200);
    assert.equal(faq.data.source, "fallback");
    assert.equal(faq.data.faqs.length, 1);
    assert.equal(faq.data.faqs[0].id, "refund");
    assert.ok(faq.data.faqs[0].answer.includes("admin"));
    assert.equal(faq.data.listings.length, 0);
    // No secrets or config keys are ever returned to the client.
    assert.equal(JSON.stringify(faq.data).includes("geminiApiKey"), false);

    const tooSmall = await api("/api/ai/assistant", { method: "POST", body: { message: "a" } });
    assert.equal(tooSmall.status, 400);
  });

  test("notifications: list, unread count, mark read and ownership", async () => {
    const { tokens } = state;

    assert.equal((await api("/api/notifications")).status, 401);
    const list = await api("/api/notifications", { token: tokens.buyer2 });
    assert.equal(list.status, 200);
    assert.ok(list.data.notifications.length >= 1);
    assert.ok(list.data.unreadCount >= 1);
    const notification = list.data.notifications[0];
    assert.equal(notification.read, false);

    // Another user cannot mark someone else's notification.
    assert.equal((await api(`/api/notifications/${notification._id}/read`, { method: "PATCH", token: tokens.buyer })).status, 404);
    const read = await api(`/api/notifications/${notification._id}/read`, { method: "PATCH", token: tokens.buyer2 });
    assert.equal(read.status, 200);
    assert.equal(read.data.notification.read, true);

    const readAll = await api("/api/notifications/read-all", { method: "PATCH", token: tokens.buyer2 });
    assert.equal(readAll.status, 200);
    const after = await api("/api/notifications", { token: tokens.buyer2 });
    assert.equal(after.data.unreadCount, 0);
  });
});
