import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDB } from "../../config/db.js";
import { getStripe } from "../../config/stripe.js";
import {
  verifyToken,
  requireAdmin,
  requireApprovedSeller,
} from "../../middleware/auth.js";
import { createNotification } from "../../utils/notifications.js";
import {
  AppError,
  asyncHandler,
  escapeRegex,
  isValidObjectId,
  parsePagination,
  sanitizeText,
  serializeOrder,
  serializePayment,
  serializeUser,
  toObjectId,
} from "../../utils/helpers.js";

const router = Router();

async function enrichOrders(orders) {
  const db = getDB();
  const ids = new Set();
  orders.forEach((order) => {
    if (order.buyerId) ids.add(order.buyerId.toString());
    if (order.sellerId) ids.add(order.sellerId.toString());
  });
  const users = ids.size
    ? await db.collection("user").find({ _id: { $in: [...ids].map((id) => toObjectId(id)) } }).toArray()
    : [];
  const userMap = new Map(users.map((user) => [user._id.toString(), serializeUser(user)]));
  return orders.map((order) => {
    const buyer = userMap.get(order.buyerId.toString());
    const seller = userMap.get(order.sellerId.toString());
    return serializeOrder({
      ...order,
      buyer: buyer
        ? { id: buyer.id, name: buyer.name, email: buyer.email, phone: buyer.phone }
        : null,
      seller: seller
        ? {
            id: seller.id,
            name: seller.name,
            email: seller.email,
            businessName: seller.businessName,
            profileImage: seller.profileImage,
          }
        : null,
    });
  });
}

async function listOrders(filter, query, defaultLimit = 20) {
  const { page, limit, skip } = parsePagination(query, defaultLimit, 100);
  const db = getDB();
  const [orders, total] = await Promise.all([
    db.collection("orders").find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    db.collection("orders").countDocuments(filter),
  ]);
  return {
    orders: await enrichOrders(orders),
    pagination: { page, pageSize: limit, totalResults: total, totalPages: Math.ceil(total / limit) || 1 },
  };
}

router.get(
  "/my",
  verifyToken,
  asyncHandler(async (req, res) => {
    const filter = { buyerId: toObjectId(req.user.id) };
    if (req.query.status) filter.status = sanitizeText(req.query.status, 20);
    if (req.query.paymentStatus) filter.paymentStatus = sanitizeText(req.query.paymentStatus, 20);
    const result = await listOrders(filter, req.query);
    res.json({ success: true, ...result });
  }),
);

router.get(
  "/seller",
  verifyToken,
  requireApprovedSeller,
  asyncHandler(async (req, res) => {
    const filter = { sellerId: toObjectId(req.user.id) };
    if (req.query.status) filter.status = sanitizeText(req.query.status, 20);
    if (req.query.paymentStatus) filter.paymentStatus = sanitizeText(req.query.paymentStatus, 20);
    const result = await listOrders(filter, req.query);
    res.json({ success: true, ...result });
  }),
);

router.get(
  "/admin",
  verifyToken,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const filter = {};
    if (req.query.status) filter.status = sanitizeText(req.query.status, 20);
    if (req.query.paymentStatus) filter.paymentStatus = sanitizeText(req.query.paymentStatus, 20);
    const search = sanitizeText(req.query.search, 100);
    if (search) {
      const db = getDB();
      const regex = new RegExp(escapeRegex(search), "i");
      const matchingUsers = await db
        .collection("user")
        .find({ $or: [{ name: regex }, { email: regex }] })
        .project({ _id: 1 })
        .toArray();
      const userIds = matchingUsers.map((user) => user._id);
      const or = [{ "listingSnapshot.title": regex }, { buyerId: { $in: userIds } }, { sellerId: { $in: userIds } }];
      if (/^[a-f\d]{24}$/i.test(search)) or.push({ _id: new ObjectId(search) });
      filter.$or = or;
    }
    const dateFrom = req.query.dateFrom ? new Date(req.query.dateFrom) : null;
    const dateTo = req.query.dateTo ? new Date(req.query.dateTo) : null;
    if (dateFrom && !Number.isNaN(dateFrom.getTime())) filter.createdAt = { $gte: dateFrom };
    if (dateTo && !Number.isNaN(dateTo.getTime())) {
      const end = new Date(dateTo);
      end.setHours(23, 59, 59, 999);
      filter.createdAt = { ...(filter.createdAt || {}), $lte: end };
    }
    const result = await listOrders(filter, req.query);
    res.json({ success: true, ...result });
  }),
);

router.get(
  "/:id",
  verifyToken,
  asyncHandler(async (req, res) => {
    const orderId = toObjectId(req.params.id, "order id");
    const db = getDB();
    const order = await db.collection("orders").findOne({ _id: orderId });
    if (!order) throw new AppError(404, "Order not found");
    const allowed =
      req.user.role === "admin" ||
      order.buyerId.toString() === req.user.id ||
      order.sellerId.toString() === req.user.id;
    if (!allowed) throw new AppError(403, "You do not have access to this order");
    const [enriched] = await enrichOrders([order]);
    const [payment, review] = await Promise.all([
      db.collection("payments").findOne({ orderId }),
      db.collection("reviews").findOne({ orderId }),
    ]);
    res.json({
      success: true,
      order: enriched,
      payment: serializePayment(payment),
      review: review
        ? {
            _id: review._id.toString(),
            rating: review.rating,
            comment: review.comment,
            createdAt: review.createdAt,
          }
        : null,
    });
  }),
);

router.patch(
  "/:id/status",
  verifyToken,
  asyncHandler(async (req, res) => {
    const orderId = toObjectId(req.params.id, "order id");
    const nextStatus = sanitizeText(req.body?.status, 20).toLowerCase();
    const db = getDB();
    const order = await db.collection("orders").findOne({ _id: orderId });
    if (!order) throw new AppError(404, "Order not found");
    const isBuyer = order.buyerId.toString() === req.user.id;
    const isSeller = order.sellerId.toString() === req.user.id;
    const isAdmin = req.user.role === "admin";
    const now = new Date();
    const updates = { updatedAt: now };

    if (nextStatus === "shipped") {
      if (!isSeller) throw new AppError(403, "Only the seller can mark this order as shipped");
      if (order.status !== "confirmed" || order.paymentStatus !== "paid") {
        throw new AppError(409, "Only paid and confirmed orders can be marked as shipped");
      }
      updates.status = "shipped";
      updates.shippedAt = now;
      const shipResult = await db.collection("orders").updateOne(
        { _id: orderId, status: "confirmed", paymentStatus: "paid" },
        { $set: updates },
      );
      if (shipResult.matchedCount === 0) {
        throw new AppError(409, "Only paid and confirmed orders can be marked as shipped");
      }
      await createNotification({
        userId: order.buyerId,
        type: "order",
        title: "Order shipped",
        message: `Your order for "${order.listingSnapshot?.title || "your purchase"}" has been shipped.`,
        link: `/dashboard/user/orders/${order._id}`,
      });
    } else if (nextStatus === "delivered") {
      if (!isBuyer) throw new AppError(403, "Only the buyer can mark this order as delivered");
      if (order.status !== "shipped" || order.paymentStatus !== "paid") {
        throw new AppError(409, "Only shipped and paid orders can be marked as delivered");
      }
      updates.status = "delivered";
      updates.deliveredAt = now;
      const deliverResult = await db.collection("orders").updateOne(
        { _id: orderId, status: "shipped", paymentStatus: "paid" },
        { $set: updates },
      );
      if (deliverResult.matchedCount === 0) {
        throw new AppError(409, "Only shipped and paid orders can be marked as delivered");
      }
      await createNotification({
        userId: order.sellerId,
        type: "order",
        title: "Order delivered",
        message: `Buyer marked "${order.listingSnapshot?.title || "your listing"}" as delivered.`,
        link: "/dashboard/seller/sales",
      });
    } else if (nextStatus === "cancelled") {
      if (!isBuyer && !isSeller && !isAdmin) {
        throw new AppError(403, "You do not have permission to cancel this order");
      }
      if (order.status !== "pending" || order.paymentStatus !== "unpaid") {
        throw new AppError(409, "Only unpaid pending orders can be cancelled");
      }
      const payment = await db.collection("payments").findOne({ orderId });
      if (payment?.sessionId && payment.status === "pending") {
        const stripe = getStripe();
        const session = await stripe.checkout.sessions.retrieve(payment.sessionId);
        if (session.status === "complete" && session.payment_status === "paid") {
          throw new AppError(409, "Payment has already completed. Please verify the order instead.");
        }
        if (session.status === "open") {
          try {
            await stripe.checkout.sessions.expire(payment.sessionId);
          } catch (error) {
            if (error.type !== "StripeInvalidRequestError") throw error;
          }
        }
      }
      updates.status = "cancelled";
      updates.cancelledAt = now;
      const cancelResult = await db.collection("orders").updateOne(
        { _id: orderId, status: "pending", paymentStatus: "unpaid" },
        { $set: updates },
      );
      if (cancelResult.matchedCount === 0) {
        throw new AppError(409, "Order status changed and can no longer be cancelled");
      }
      if (payment?.status === "pending") {
        await db.collection("payments").updateOne(
          { _id: payment._id, status: "pending" },
          {
            $set: {
              status: "failed",
              paymentStatus: "failed",
              gatewayResponse: { cancelled: true, reason: "order cancelled" },
              updatedAt: now,
            },
          },
        );
      }
      await db.collection("listings").updateOne(
        { _id: order.listingId, reservedOrderId: order._id },
        { $set: { reservedOrderId: null, reservedUntil: null } },
      );
    } else {
      throw new AppError(400, "Invalid order status transition");
    }

    const updated = await db.collection("orders").findOne({ _id: orderId });
    const [enriched] = await enrichOrders([updated]);
    res.json({ success: true, message: `Order marked as ${nextStatus}`, order: enriched });
  }),
);

router.patch(
  "/:id/refund",
  verifyToken,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const orderId = toObjectId(req.params.id, "order id");
    const db = getDB();
    const order = await db.collection("orders").findOne({ _id: orderId });
    if (!order) throw new AppError(404, "Order not found");
    if (order.paymentStatus !== "paid" || order.status === "refunded" || order.status === "cancelled") {
      throw new AppError(409, "Only paid orders are eligible for a refund");
    }
    const payment = await db.collection("payments").findOne({ orderId });
    if (!payment?.paymentIntentId) {
      throw new AppError(409, "No Stripe payment reference found for this order");
    }
    const stripe = getStripe();
    const refund = await stripe.refunds.create({ payment_intent: payment.paymentIntentId });
    const now = new Date();
    await db.collection("payments").updateOne(
      { _id: payment._id },
      {
        $set: {
          status: "refunded",
          paymentStatus: "refunded",
          gatewayResponse: {
            ...(payment.gatewayResponse || {}),
            refund: { id: refund.id, status: refund.status, amount: refund.amount },
          },
          updatedAt: now,
        },
      },
    );
    const orderRefundUpdate = await db.collection("orders").updateOne(
      { _id: orderId, paymentStatus: "paid", status: { $nin: ["refunded", "cancelled"] } },
      { $set: { status: "refunded", paymentStatus: "refunded", refundedAt: now, updatedAt: now } },
    );
    if (orderRefundUpdate.matchedCount === 0) {
      throw new AppError(409, "Order has already been refunded or is no longer eligible");
    }
    if (order.status === "confirmed" || order.status === "pending") {
      await db.collection("listings").updateOne(
        { _id: order.listingId, deleted: { $ne: true }, status: "sold" },
        { $set: { status: "active", soldAt: null, soldTo: null, reservedOrderId: null, reservedUntil: null, updatedAt: now } },
      );
    }
    await createNotification({
      userId: order.buyerId,
      type: "payment",
      title: "Refund processed",
      message: `Your refund for order ${order._id} has been processed.`,
      link: `/dashboard/user/orders/${order._id}`,
    });
    await createNotification({
      userId: order.sellerId,
      type: "order",
      title: "Order refunded",
      message: `Order ${order._id} was refunded by an admin.`,
      link: "/dashboard/seller/sales",
    });
    res.json({ success: true, message: "Refund processed", refundId: refund.id });
  }),
);

export default router;
