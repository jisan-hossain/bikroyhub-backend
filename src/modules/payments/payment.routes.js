import { Router } from "express";
import { getDB } from "../../config/db.js";
import { verifyToken, requireAdmin, requireApprovedSeller, requireBuyer } from "../../middleware/auth.js";
import {
  AppError,
  asyncHandler,
  escapeRegex,
  isValidObjectId,
  parsePagination,
  serializeOrder,
  serializePayment,
  toObjectId,
} from "../../utils/helpers.js";
import {
  cancelCheckout,
  createCheckoutSession,
  syncPaymentForOrder,
  verifyCheckout,
} from "./payment.service.js";

const router = Router();

router.post(
  "/checkout",
  verifyToken,
  requireBuyer,
  asyncHandler(async (req, res) => {
    const result = await createCheckoutSession(req.user, req.body);
    res.json({
      success: true,
      message: "Checkout session created",
      ...result,
    });
  }),
);

router.post(
  "/checkout-verify",
  verifyToken,
  asyncHandler(async (req, res) => {
    const result = await verifyCheckout(req.user, req.body?.sessionId);
    res.json({
      success: true,
      message: "Payment verified successfully",
      ...result,
    });
  }),
);

router.post(
  "/checkout-cancel",
  verifyToken,
  asyncHandler(async (req, res) => {
    const result = await cancelCheckout(req.user, req.body);
    res.json({
      success: true,
      message: result.alreadyPaid ? "Payment already completed" : "Checkout cancelled",
      ...result,
    });
  }),
);

router.get(
  "/status/:orderId",
  verifyToken,
  asyncHandler(async (req, res) => {
    const result = await syncPaymentForOrder(req.user, req.params.orderId, { allowForce: true });
    res.json({
      success: true,
      order: serializeOrder(result.order),
      payment: serializePayment(result.payment),
      ...(result.warning ? { warning: result.warning } : {}),
    });
  }),
);

async function listPaymentsWithDetails(filter, query, defaultLimit = 20) {
  const { page, limit, skip } = parsePagination(query, defaultLimit, 100);
  const db = getDB();
  const [docs, total] = await Promise.all([
    db
      .collection("payments")
      .aggregate([
        { $match: filter },
        { $sort: { createdAt: -1 } },
        { $skip: skip },
        { $limit: limit },
        {
          $lookup: {
            from: "orders",
            localField: "orderId",
            foreignField: "_id",
            as: "orderDoc",
          },
        },
        { $unwind: { path: "$orderDoc", preserveNullAndEmptyArrays: true } },
        {
          $lookup: {
            from: "user",
            localField: "userId",
            foreignField: "_id",
            as: "buyerDoc",
          },
        },
        { $unwind: { path: "$buyerDoc", preserveNullAndEmptyArrays: true } },
        {
          $lookup: {
            from: "user",
            localField: "sellerId",
            foreignField: "_id",
            as: "sellerDoc",
          },
        },
        { $unwind: { path: "$sellerDoc", preserveNullAndEmptyArrays: true } },
      ])
      .toArray(),
    db.collection("payments").countDocuments(filter),
  ]);

  return {
    payments: docs.map((doc) => ({
      ...serializePayment(doc),
      order: doc.orderDoc
        ? {
            _id: doc.orderDoc._id.toString(),
            status: doc.orderDoc.status,
            paymentStatus: doc.orderDoc.paymentStatus,
            listingTitle: doc.orderDoc.listingSnapshot?.title || "",
            listingImage: doc.orderDoc.listingSnapshot?.image || "",
          }
        : null,
      buyer: doc.buyerDoc
        ? { id: doc.buyerDoc._id.toString(), name: doc.buyerDoc.name, email: doc.buyerDoc.email }
        : null,
      seller: doc.sellerDoc
        ? {
            id: doc.sellerDoc._id.toString(),
            name: doc.sellerDoc.name,
            email: doc.sellerDoc.email,
            businessName: doc.sellerDoc.businessName || "",
          }
        : null,
    })),
    pagination: {
      page,
      pageSize: limit,
      totalResults: total,
      totalPages: Math.ceil(total / limit) || 1,
    },
  };
}

const VALID_PAYMENT_STATUSES = ["pending", "paid", "failed", "refunded"];

function parseStatusFilter(rawStatus) {
  if (!rawStatus) return null;
  const status = String(rawStatus).toLowerCase();
  if (!VALID_PAYMENT_STATUSES.includes(status)) {
    throw new AppError(400, "Invalid payment status filter");
  }
  return status;
}

router.get(
  "/my",
  verifyToken,
  asyncHandler(async (req, res) => {
    const filter = { userId: toObjectId(req.user.id) };
    const status = parseStatusFilter(req.query.status);
    if (status) filter.status = status;
    const result = await listPaymentsWithDetails(filter, req.query);
    res.json({ success: true, ...result });
  }),
);

router.get(
  "/seller",
  verifyToken,
  requireApprovedSeller,
  asyncHandler(async (req, res) => {
    const filter = { sellerId: toObjectId(req.user.id) };
    const status = parseStatusFilter(req.query.status);
    if (status) filter.status = status;
    const result = await listPaymentsWithDetails(filter, req.query);
    res.json({ success: true, ...result });
  }),
);

router.get(
  "/",
  verifyToken,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const filter = {};
    const status = parseStatusFilter(req.query.status);
    if (status) filter.status = status;
    const search = String(req.query.search || "").trim();
    if (search) {
      const regex = new RegExp(escapeRegex(search), "i");
      const or = [{ transactionId: regex }, { sessionId: regex }, { customerEmail: regex }];
      if (isValidObjectId(search)) or.push({ orderId: toObjectId(search) });
      filter.$or = or;
    }
    const result = await listPaymentsWithDetails(filter, req.query);
    res.json({ success: true, ...result });
  }),
);

export default router;
