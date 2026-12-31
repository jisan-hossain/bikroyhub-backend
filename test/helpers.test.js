import test from "node:test";
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";

import { AppError, escapeRegex, isValidObjectId, parsePagination, sanitizeText, serializeListing, serializeOrder, serializePayment, serializeUser, slugify, toObjectId } from "../src/utils/helpers.js";
import { getStripeMode } from "../src/config/env.js";
import { toStripeAmount } from "../src/modules/payments/payment.service.js";

test("getStripeMode only inspects the key prefix", () => {
  assert.equal(getStripeMode(""), "unconfigured");
  assert.equal(getStripeMode("sk_test_abc123"), "test");
  assert.equal(getStripeMode("sk_live_abc123"), "live");
  assert.equal(getStripeMode("rk_test_something"), "unknown");
});

test("toStripeAmount converts to the smallest currency unit", () => {
  assert.equal(toStripeAmount(14500, "bdt"), 1450000);
  assert.equal(toStripeAmount(19.99, "usd"), 1999);
  assert.equal(toStripeAmount(0.1, "bdt"), 10);
  assert.equal(toStripeAmount(1234.567, "bdt"), 123457);
  // Zero-decimal currencies are not multiplied.
  assert.equal(toStripeAmount(1500, "jpy"), 1500);
  assert.equal(toStripeAmount(500, "KRW"), 500);
});

test("slugify creates URL-safe category slugs", () => {
  assert.equal(slugify("Home Appliances"), "home-appliances");
  assert.equal(slugify("  Electronics & Gadgets!  "), "electronics-gadgets");
  assert.equal(slugify("---"), "");
});

test("escapeRegex escapes user input for safe RegExp search", () => {
  const pattern = new RegExp(escapeRegex("a+b(c)?.[d]"), "i");
  assert.ok(pattern.test("prefix A+B(C)?.[D] suffix"));
  assert.equal(pattern.test("aab c d"), false);
});

test("parsePagination clamps page and limit", () => {
  assert.deepEqual(parsePagination({}, 12, 50), { page: 1, limit: 12, skip: 0 });
  assert.deepEqual(parsePagination({ page: "3", limit: "10" }, 12, 50), { page: 3, limit: 10, skip: 20 });
  assert.deepEqual(parsePagination({ page: "-5", limit: "999" }, 12, 50), { page: 1, limit: 50, skip: 0 });
  assert.deepEqual(parsePagination({ page: "abc", limit: "0" }, 12, 50), { page: 1, limit: 12, skip: 0 });
});

test("ObjectId validation and conversion", () => {
  const id = new ObjectId();
  assert.equal(isValidObjectId(id), true);
  assert.equal(isValidObjectId(id.toString()), true);
  assert.equal(isValidObjectId("not-an-id"), false);
  assert.deepEqual(toObjectId(id.toString()), id);
  assert.throws(() => toObjectId("nope", "order id"), (error) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.status, 400);
    assert.match(error.message, /Invalid order id/);
    return true;
  });
});

test("sanitizeText trims and truncates", () => {
  assert.equal(sanitizeText("  hello  "), "hello");
  assert.equal(sanitizeText("abcdef", 3), "abc");
  assert.equal(sanitizeText(undefined), "");
  assert.equal(sanitizeText(null), "");
});

test("serializeUser hides private fields and never exposes secrets", () => {
  const id = new ObjectId();
  const user = serializeUser({
    _id: id,
    name: "Karim",
    email: "karim@example.com",
    password: "should-never-leak",
    role: "user",
    createdAt: new Date("2026-01-01"),
  });
  assert.equal(user.id, id.toString());
  assert.equal(user.role, "user");
  assert.equal(user.sellerStatus, "none");
  assert.equal(user.isBanned, false);
  assert.equal("password" in user, false);
  assert.equal(serializeUser(null), null);
});

test("serializeListing converts references and includes seller when provided", () => {
  const listingId = new ObjectId();
  const sellerId = new ObjectId();
  const categoryId = new ObjectId();
  const listing = serializeListing(
    {
      _id: listingId,
      title: "Phone",
      description: "Good phone",
      price: 1000,
      sellerId,
      categoryId,
      images: ["https://example.com/a.jpg"],
      views: 4,
    },
    { _id: sellerId, name: "Rahim", businessName: "Rahim Store" },
  );
  assert.equal(listing._id, listingId.toString());
  assert.equal(listing.sellerId, sellerId.toString());
  assert.equal(listing.categoryId, categoryId.toString());
  assert.equal(listing.seller.businessName, "Rahim Store");
  assert.equal(listing.isFeatured, false);
  assert.equal(serializeListing(null), null);
});

test("serializeOrder falls back to the listing snapshot and maps payment status", () => {
  const orderId = new ObjectId();
  const buyerId = new ObjectId();
  const sellerId = new ObjectId();
  const listingId = new ObjectId();
  const order = serializeOrder({
    _id: orderId,
    buyerId,
    sellerId,
    listingId,
    amount: 500,
    currency: "bdt",
    status: "confirmed",
    paymentStatus: "paid",
    listingSnapshot: { title: "Snapshot title", price: 500 },
  });
  assert.equal(order._id, orderId.toString());
  assert.equal(order.orderId, orderId.toString());
  assert.equal(order.buyerId, buyerId.toString());
  assert.equal(order.listing.title, "Snapshot title");
  assert.equal(order.paymentStatus, "paid");
  assert.equal(order.currency, "bdt");
  assert.equal(serializeOrder(null), null);
});

test("serializePayment converts ids and defaults", () => {
  const id = new ObjectId();
  const orderId = new ObjectId();
  const payment = serializePayment({
    _id: id,
    orderId,
    userId: new ObjectId(),
    amount: 99,
    status: "pending",
  });
  assert.equal(payment._id, id.toString());
  assert.equal(payment.orderId, orderId.toString());
  assert.equal(payment.paymentStatus, "pending");
  assert.equal(payment.method, "stripe");
  assert.equal(payment.currency, "bdt");
  assert.equal(serializePayment(null), null);
});
