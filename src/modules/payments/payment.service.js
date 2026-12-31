import { ObjectId } from "mongodb";
import { getDB } from "../../config/db.js";
import { env, getStripeMode } from "../../config/env.js";
import { getStripe } from "../../config/stripe.js";
import { createNotification } from "../../utils/notifications.js";
import {
  AppError,
  sanitizeText,
  serializeOrder,
  serializePayment,
} from "../../utils/helpers.js";

const ZERO_DECIMAL_CURRENCIES = new Set([
  "bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg",
  "rwf", "ugx", "vnd", "vuv", "xaf", "xof", "xpf",
]);

export function toStripeAmount(amount, currency = env.stripeCurrency) {
  const factor = ZERO_DECIMAL_CURRENCIES.has(currency.toLowerCase()) ? 1 : 100;
  return Math.round(Number(amount) * factor);
}

function normalizeShippingAddress(input) {
  if (typeof input === "string") {
    const address = sanitizeText(input, 400);
    if (address.length < 5) throw new AppError(400, "Shipping address is required");
    return { fullName: "", phone: "", address, city: "", note: "" };
  }
  if (!input || typeof input !== "object") {
    throw new AppError(400, "Shipping address is required");
  }
  const address = sanitizeText(input.address, 400);
  if (address.length < 5) throw new AppError(400, "Shipping address must be at least 5 characters");
  return {
    fullName: sanitizeText(input.fullName, 100),
    phone: sanitizeText(input.phone, 30),
    address,
    city: sanitizeText(input.city, 100),
    note: sanitizeText(input.note, 300),
  };
}

function validateSessionId(sessionId) {
  if (typeof sessionId !== "string" || !sessionId.trim()) {
    throw new AppError(400, "Session ID is required");
  }
  const value = sessionId.trim();
  if (!/^cs_(test|live)_[A-Za-z0-9]+$/.test(value)) {
    throw new AppError(400, "Invalid checkout session ID");
  }
  return value;
}

function sessionIdMode(sessionId) {
  return sessionId.startsWith("cs_test_") ? "test" : "live";
}

// Shared validation used by both verification and status sync.
function assertSessionMatches(session, payment, order, userId) {
  if (session.metadata?.userId && session.metadata.userId !== userId) {
    throw new AppError(403, "This session does not belong to the logged-in user");
  }
  if (payment.userId.toString() !== userId) {
    throw new AppError(403, "This payment does not belong to the logged-in user");
  }
  if (session.metadata?.orderId !== order._id.toString()) {
    throw new AppError(409, "Payment session does not match the order");
  }
  if (session.metadata?.listingId && session.metadata.listingId !== order.listingId.toString()) {
    throw new AppError(409, "Payment session does not match the listing");
  }
  if (session.metadata?.sellerId && session.metadata.sellerId !== order.sellerId.toString()) {
    throw new AppError(409, "Payment session does not match the seller");
  }
  const expectedAmount = toStripeAmount(order.amount, order.currency);
  if (session.amount_total !== expectedAmount) {
    throw new AppError(409, "Payment amount does not match the order amount");
  }
  if (String(session.currency || "").toLowerCase() !== String(order.currency || "bdt").toLowerCase()) {
    throw new AppError(409, "Payment currency does not match the order currency");
  }
}

async function releaseReservation(db, listingId, orderId) {
  await db.collection("listings").updateOne(
    { _id: listingId, reservedOrderId: orderId },
    { $set: { reservedOrderId: null, reservedUntil: null } },
  );
}

// Marks a Stripe session as paid and keeps payment, order and listing in sync.
// Idempotent: safe to call repeatedly for the same session/order.
export async function finalizePayment(session, payment) {
  const db = getDB();
  const now = new Date();
  const orderId = payment.orderId;
  const paymentIntentId =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : session.payment_intent?.id || null;
  const transactionId = paymentIntentId || session.id;

  const order = await db.collection("orders").findOne({ _id: orderId });
  if (!order) throw new AppError(404, "Order not found for this payment");
  if (payment.status === "refunded" || order.paymentStatus === "refunded" || order.status === "refunded") {
    throw new AppError(409, "This payment has already been refunded and cannot be re-verified as paid");
  }

  const previousPayment = await db.collection("payments").findOneAndUpdate(
    { _id: payment._id, status: { $ne: "refunded" } },
    {
      $set: {
        status: "paid",
        paymentStatus: "paid",
        sessionId: session.id,
        transactionId,
        paymentIntentId,
        customerEmail: session.customer_email || payment.customerEmail || "",
        paymentDate: now,
        gatewayResponse: {
          id: session.id,
          status: session.status,
          payment_status: session.payment_status,
          amount_total: session.amount_total,
          currency: session.currency,
          payment_intent: paymentIntentId,
        },
        updatedAt: now,
      },
    },
    { returnDocument: "before" },
  );
  if (!previousPayment) {
    throw new AppError(409, "This payment has already been refunded or is no longer eligible");
  }
  const wasAlreadyPaid = previousPayment.status === "paid";

  const orderUpdate = await db.collection("orders").updateOne(
    { _id: order._id, paymentStatus: { $ne: "paid" } },
    { $set: { paymentStatus: "paid", status: "confirmed", updatedAt: now } },
  );
  if (orderUpdate.matchedCount === 0 && order.paymentStatus !== "paid") {
    throw new AppError(500, "Failed to update order payment status");
  }

  const listingUpdate = await db.collection("listings").updateOne(
    { _id: order.listingId },
    {
      $set: {
        status: "sold",
        soldAt: now,
        soldTo: order.buyerId,
        reservedOrderId: null,
        reservedUntil: null,
        updatedAt: now,
      },
    },
  );
  if (listingUpdate.matchedCount === 0) {
    throw new AppError(500, "Failed to update listing status after payment");
  }

  const updatedPayment = await db.collection("payments").findOne({ _id: payment._id });
  const updatedOrder = await db.collection("orders").findOne({ _id: order._id });

  if (!wasAlreadyPaid) {
    await createNotification({
      userId: order.buyerId,
      type: "payment",
      title: "Payment successful",
      message: `Payment for "${order.listingSnapshot?.title || "your order"}" was verified.`,
      link: `/dashboard/user/orders/${order._id}`,
    });
    await createNotification({
      userId: order.sellerId,
      type: "order",
      title: "New paid order received",
      message: `A buyer paid for "${order.listingSnapshot?.title || "your listing"}". Please prepare shipment.`,
      link: "/dashboard/seller/sales",
    });
  }

  return { payment: updatedPayment, order: updatedOrder };
}

async function markCancelled(payment, reason) {
  const db = getDB();
  const now = new Date();
  await db.collection("payments").updateOne(
    { _id: payment._id, status: "pending" },
    {
      $set: {
        status: "failed",
        paymentStatus: "failed",
        gatewayResponse: { cancelled: true, reason, at: now.toISOString() },
        updatedAt: now,
      },
    },
  );
  await db.collection("orders").updateOne(
    { _id: payment.orderId, paymentStatus: { $ne: "paid" }, status: "pending" },
    { $set: { status: "cancelled", updatedAt: now } },
  );
  await releaseReservation(db, payment.listingId, payment.orderId);
}

export async function createCheckoutSession(user, body) {
  const listingId = body?.listingId;
  if (!listingId || !/^[a-f\d]{24}$/i.test(String(listingId))) {
    throw new AppError(400, "Valid listing ID is required");
  }
  const listingObjectId = new ObjectId(String(listingId));
  if (body?.quantity !== undefined && Number(body.quantity) !== 1) {
    throw new AppError(400, "Only 1 unit is available for this listing");
  }
  const shippingAddress = normalizeShippingAddress(body?.shippingAddress);
  const db = getDB();
  const stripe = getStripe(); // fail early if key missing
  const buyerId = new ObjectId(user.id);

  const listing = await db.collection("listings").findOne({ _id: listingObjectId, deleted: { $ne: true } });
  if (!listing) throw new AppError(404, "Listing not found");
  if (listing.status !== "active") throw new AppError(409, "This listing is not available for purchase");
  if (listing.sellerId.toString() === user.id) throw new AppError(400, "You cannot buy your own listing");
  if (!Number.isFinite(listing.price) || listing.price <= 0) throw new AppError(400, "Listing has an invalid price");

  // Reuse an existing open checkout for the same buyer and listing.
  const existingPayment = await db
    .collection("payments")
    .findOne({ listingId: listingObjectId, userId: buyerId, status: "pending" });
  if (existingPayment?.sessionId) {
    try {
      const oldSession = await stripe.checkout.sessions.retrieve(existingPayment.sessionId);
      if (
        oldSession.status === "open" &&
        oldSession.payment_status === "unpaid" &&
        oldSession.expires_at * 1000 > Date.now()
      ) {
        return {
          replayed: true,
          url: existingPayment.checkoutUrl || oldSession.url,
          sessionId: existingPayment.sessionId,
          orderId: existingPayment.orderId.toString(),
          paymentId: existingPayment._id.toString(),
        };
      }
      if (oldSession.status === "expired") {
        await markCancelled(existingPayment, "expired");
      } else if (oldSession.status === "complete" && oldSession.payment_status === "paid") {
        const oldOrder = await db.collection("orders").findOne({ _id: existingPayment.orderId });
        if (oldOrder) {
          const result = await finalizePayment(oldSession, existingPayment);
          return {
            alreadyPaid: true,
            url: `${env.clientUrl}/payment/success?session_id=${existingPayment.sessionId}`,
            sessionId: existingPayment.sessionId,
            orderId: result.order._id.toString(),
            paymentId: result.payment._id.toString(),
          };
        }
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(502, "Payment provider is temporarily unavailable. Please try again.");
    }
  }

  // Atomically reserve the listing so two buyers cannot buy it at the same time.
  const now = new Date();
  const orderId = new ObjectId();
  const reserved = await db.collection("listings").findOneAndUpdate(
    {
      _id: listingObjectId,
      status: "active",
      deleted: { $ne: true },
      $or: [
        { reservedOrderId: { $exists: false } },
        { reservedOrderId: null },
        { reservedUntil: { $lt: now } },
      ],
    },
    { $set: { reservedOrderId: orderId, reservedUntil: new Date(now.getTime() + 30 * 60 * 1000) } },
    { returnDocument: "after" },
  );
  if (!reserved) throw new AppError(409, "This listing is reserved by another pending checkout");

  const currency = env.stripeCurrency;
  const amount = listing.price;
  const orderDoc = {
    _id: orderId,
    buyerId,
    sellerId: listing.sellerId,
    listingId: listing._id,
    amount,
    currency,
    status: "pending",
    paymentStatus: "unpaid",
    shippingAddress,
    listingSnapshot: {
      title: listing.title,
      image: listing.images?.[0] || "",
      price: listing.price,
      condition: listing.condition,
      location: listing.location,
    },
    createdAt: now,
    updatedAt: now,
  };
  await db.collection("orders").insertOne(orderDoc);

  const paymentDoc = {
    orderId,
    userId: buyerId,
    buyerId,
    sellerId: listing.sellerId,
    listingId: listing._id,
    amount,
    currency,
    method: "stripe",
    status: "pending",
    paymentStatus: "pending",
    sessionId: null,
    checkoutUrl: null,
    transactionId: null,
    paymentIntentId: null,
    customerEmail: user.email,
    paymentDate: null,
    gatewayResponse: null,
    createdAt: now,
    updatedAt: now,
  };
  const insertedPayment = await db.collection("payments").insertOne(paymentDoc);
  const paymentId = insertedPayment.insertedId;

  let session;
  try {
    session = await stripe.checkout.sessions.create(
      {
        mode: "payment",
        customer_email: user.email,
        client_reference_id: orderId.toString(),
        line_items: [
          {
            price_data: {
              currency,
              product_data: {
                name: listing.title.slice(0, 120),
                description: `${listing.condition} • ${listing.location}`.slice(0, 250),
              },
              unit_amount: toStripeAmount(amount, currency),
            },
            quantity: 1,
          },
        ],
        metadata: {
          userId: user.id,
          buyerId: user.id,
          orderId: orderId.toString(),
          paymentId: paymentId.toString(),
          listingId: listing._id.toString(),
          sellerId: listing.sellerId.toString(),
          buyerEmail: user.email,
          productTitle: listing.title.slice(0, 400),
          amount: String(toStripeAmount(amount, currency)),
          currency,
        },
        success_url: `${env.clientUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${env.clientUrl}/payment/cancel?orderId=${orderId.toString()}&session_id={CHECKOUT_SESSION_ID}`,
        expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
      },
      { idempotencyKey: `checkout-${orderId.toString()}` },
    );
  } catch (error) {
    await markCancelled({ ...paymentDoc, _id: paymentId }, "session creation failed");
    throw error;
  }

  const saved = await db.collection("payments").updateOne(
    { _id: paymentId },
    { $set: { sessionId: session.id, checkoutUrl: session.url, updatedAt: new Date() } },
  );
  if (saved.modifiedCount !== 1) {
    // Do not leave a payable Stripe session without a saved session ID.
    try {
      await stripe.checkout.sessions.expire(session.id);
    } catch {
      // Best-effort cleanup; the order is already marked cancelled below.
    }
    await markCancelled({ ...paymentDoc, _id: paymentId }, "failed to save session id");
    throw new AppError(500, "Failed to save checkout session. Please try again.");
  }

  return {
    url: session.url,
    sessionId: session.id,
    orderId: orderId.toString(),
    paymentId: paymentId.toString(),
  };
}

export async function verifyCheckout(user, rawSessionId) {
  const sessionId = validateSessionId(rawSessionId);
  const expectedMode = getStripeMode();
  if (expectedMode === "unconfigured") {
    throw new AppError(503, "Stripe is not configured. Add STRIPE_SECRET_KEY to backend/.env");
  }
  if (expectedMode !== "unknown" && sessionIdMode(sessionId) !== expectedMode) {
    throw new AppError(400, "Stripe test/live mode mismatch between session and server key");
  }

  const stripe = getStripe();
  const session = await stripe.checkout.sessions.retrieve(sessionId);

  const { status, payment_status, customer_email, metadata, payment_intent } = session;
  if (status !== "complete" || payment_status !== "paid") {
    throw new AppError(400, "Payment verification failed");
  }
  if (metadata?.userId !== user.id) {
    throw new AppError(403, "This session does not belong to the logged-in user");
  }

  const db = getDB();
  const payment = await db.collection("payments").findOne({ sessionId });
  if (!payment) {
    throw new AppError(404, "Payment record not found for this session. Please contact support.");
  }
  const order = await db.collection("orders").findOne({ _id: payment.orderId });
  if (!order) throw new AppError(404, "Order not found for this payment");

  assertSessionMatches(session, payment, order, user.id);
  if (payment.status === "refunded" || order.paymentStatus === "refunded" || order.status === "refunded") {
    throw new AppError(409, "This payment has already been refunded");
  }
  if (!customer_email) {
    // Stripe may omit email for some payment methods; keep stored buyer email fallback.
  }

  const alreadyPaid = payment.status === "paid";
  const result = await finalizePayment(
    { ...session, customer_email: customer_email || payment.customerEmail },
    payment,
  );

  return {
    alreadyVerified: alreadyPaid,
    payment: serializePayment(result.payment),
    order: serializeOrder(result.order),
  };
}

// Re-checks a pending payment with Stripe. Network errors leave it pending.
export async function syncPaymentForOrder(user, rawOrderId, { allowForce = false } = {}) {
  if (!/^[a-f\d]{24}$/i.test(String(rawOrderId))) throw new AppError(400, "Invalid order id");
  const db = getDB();
  const orderId = new ObjectId(String(rawOrderId));
  const order = await db.collection("orders").findOne({ _id: orderId });
  if (!order) throw new AppError(404, "Order not found");
  const isParticipant =
    order.buyerId.toString() === user.id || order.sellerId.toString() === user.id;
  if (!isParticipant && user.role !== "admin") {
    throw new AppError(403, "You do not have access to this order");
  }
  const payment = await db.collection("payments").findOne({ orderId });
  if (!payment) return { order, payment: null };

  if (payment.status !== "pending" || !payment.sessionId) {
    return { order, payment };
  }

  const stripe = getStripe();
  let session;
  try {
    session = await stripe.checkout.sessions.retrieve(payment.sessionId);
  } catch (error) {
    // Temporary gateway errors must not change payment status.
    if (error.type === "StripeInvalidRequestError") {
      return { order, payment, warning: "Stripe session could not be found" };
    }
    throw error;
  }

  if (session.status === "complete" && session.payment_status === "paid") {
    if (session.metadata?.userId !== order.buyerId.toString()) return { order, payment };
    assertSessionMatches(session, payment, order, order.buyerId.toString());
    const result = await finalizePayment(
      { ...session, customer_email: session.customer_email || payment.customerEmail },
      payment,
    );
    return { order: result.order, payment: result.payment };
  }

  if (session.status === "expired") {
    await markCancelled(payment, "expired");
    return {
      order: await db.collection("orders").findOne({ _id: orderId }),
      payment: await db.collection("payments").findOne({ _id: payment._id }),
    };
  }

  return { order, payment, warning: allowForce ? "Payment is still pending" : undefined };
}

export async function cancelCheckout(user, body) {
  const { sessionId, orderId } = body || {};
  const db = getDB();
  let payment = null;
  if (typeof sessionId === "string" && sessionId.trim()) {
    const cleanSessionId = validateSessionId(sessionId);
    payment = await db.collection("payments").findOne({ sessionId: cleanSessionId });
  }
  if (!payment && orderId && /^[a-f\d]{24}$/i.test(String(orderId))) {
    payment = await db.collection("payments").findOne({ orderId: new ObjectId(String(orderId)) });
  }
  if (!payment) throw new AppError(404, "Payment record not found");
  if (payment.userId.toString() !== user.id) {
    throw new AppError(403, "This payment does not belong to the logged-in user");
  }
  if (payment.status === "paid") {
    const order = await db.collection("orders").findOne({ _id: payment.orderId });
    return { alreadyPaid: true, order: serializeOrder(order), payment: serializePayment(payment) };
  }
  if (payment.status === "pending" && payment.sessionId) {
    const stripe = getStripe();
    const session = await stripe.checkout.sessions.retrieve(payment.sessionId);
    if (session.status === "complete" && session.payment_status === "paid") {
      const order = await db.collection("orders").findOne({ _id: payment.orderId });
      assertSessionMatches(session, payment, order, user.id);
      const result = await finalizePayment(session, payment);
      return {
        alreadyPaid: true,
        order: serializeOrder(result.order),
        payment: serializePayment(result.payment),
      };
    }
    if (session.status === "open") {
      try {
        await stripe.checkout.sessions.expire(payment.sessionId);
      } catch (error) {
        if (error.type !== "StripeInvalidRequestError") throw error;
      }
    }
    await markCancelled(payment, "buyer cancelled checkout");
  } else if (payment.status === "pending") {
    await markCancelled(payment, "buyer cancelled checkout");
  }
  const order = await db.collection("orders").findOne({ _id: payment.orderId });
  const updatedPayment = await db.collection("payments").findOne({ _id: payment._id });
  return { cancelled: true, order: serializeOrder(order), payment: serializePayment(updatedPayment) };
}
