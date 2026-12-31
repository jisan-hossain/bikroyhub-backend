import { Router } from "express";
import { getDB } from "../../config/db.js";
import { verifyToken, requireAdmin } from "../../middleware/auth.js";
import { createNotification } from "../../utils/notifications.js";
import {
  AppError,
  asyncHandler,
  parsePagination,
  sanitizeText,
  toObjectId,
} from "../../utils/helpers.js";

const router = Router();

function serializeReview(doc) {
  return {
    _id: doc._id.toString(),
    orderId: doc.orderId?.toString?.() || doc.orderId,
    reviewerId: doc.reviewerId?.toString?.() || doc.reviewerId,
    sellerId: doc.sellerId?.toString?.() || doc.sellerId,
    listingId: doc.listingId?.toString?.() || doc.listingId,
    rating: doc.rating,
    comment: doc.comment,
    createdAt: doc.createdAt,
    ...(doc.reviewer ? { reviewer: doc.reviewer } : {}),
    ...(doc.listing ? { listing: doc.listing } : {}),
  };
}

router.post(
  "/",
  verifyToken,
  asyncHandler(async (req, res) => {
    const orderId = toObjectId(req.body?.orderId, "order id");
    const rating = Number(req.body?.rating);
    const comment = sanitizeText(req.body?.comment, 1000);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      throw new AppError(400, "Rating must be an integer between 1 and 5");
    }
    if (comment.length < 2) throw new AppError(400, "Comment must be at least 2 characters");
    const db = getDB();
    const order = await db.collection("orders").findOne({ _id: orderId });
    if (!order) throw new AppError(404, "Order not found");
    if (order.buyerId.toString() !== req.user.id) {
      throw new AppError(403, "You can only review your own orders");
    }
    if (order.status !== "delivered") {
      throw new AppError(409, "You can only review an order after it is delivered");
    }
    const existing = await db.collection("reviews").findOne({ orderId });
    if (existing) throw new AppError(409, "You have already reviewed this order");

    const doc = {
      orderId,
      reviewerId: toObjectId(req.user.id),
      buyerId: toObjectId(req.user.id),
      sellerId: order.sellerId,
      listingId: order.listingId,
      rating,
      comment,
      createdAt: new Date(),
    };
    const result = await db.collection("reviews").insertOne(doc);
    await createNotification({
      userId: order.sellerId,
      type: "review",
      title: "New review received",
      message: `A buyer rated "${order.listingSnapshot?.title || "your listing"}" ${rating}/5.`,
      link: "/dashboard/seller",
    });
    res.status(201).json({
      success: true,
      message: "Review submitted",
      review: serializeReview({ ...doc, _id: result.insertedId }),
    });
  }),
);

router.get(
  "/my",
  verifyToken,
  asyncHandler(async (req, res) => {
    const db = getDB();
    const reviews = await db
      .collection("reviews")
      .aggregate([
        { $match: { reviewerId: toObjectId(req.user.id) } },
        { $sort: { createdAt: -1 } },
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
          $addFields: {
            listing: {
              title: "$orderDoc.listingSnapshot.title",
              image: "$orderDoc.listingSnapshot.image",
            },
          },
        },
        { $project: { orderDoc: 0 } },
      ])
      .toArray();
    res.json({ success: true, reviews: reviews.map(serializeReview) });
  }),
);

router.get(
  "/listing/:listingId",
  asyncHandler(async (req, res) => {
    const listingId = toObjectId(req.params.listingId, "listing id");
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit, 10) || 10));
    const db = getDB();
    const filter = { listingId };
    const [reviews, total] = await Promise.all([
      db
        .collection("reviews")
        .aggregate([
          { $match: filter },
          { $sort: { createdAt: -1 } },
          { $skip: (page - 1) * limit },
          { $limit: limit },
          {
            $lookup: {
              from: "user",
              localField: "reviewerId",
              foreignField: "_id",
              as: "reviewerDoc",
            },
          },
          { $unwind: { path: "$reviewerDoc", preserveNullAndEmptyArrays: true } },
          {
            $addFields: {
              reviewer: {
                id: { $toString: "$reviewerDoc._id" },
                name: "$reviewerDoc.name",
                profileImage: "$reviewerDoc.profileImage",
              },
            },
          },
          { $project: { reviewerDoc: 0 } },
        ])
        .toArray(),
      db.collection("reviews").countDocuments(filter),
    ]);
    res.json({
      success: true,
      reviews: reviews.map(serializeReview),
      pagination: { page, pageSize: limit, totalResults: total, totalPages: Math.ceil(total / limit) || 0 },
    });
  }),
);

router.get(
  "/",
  verifyToken,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query, 20, 100);
    const db = getDB();
    const total = await db.collection("reviews").countDocuments();
    const reviews = await db
      .collection("reviews")
      .aggregate([
        { $sort: { createdAt: -1 } },
        { $skip: skip },
        { $limit: limit },
        {
          $lookup: { from: "user", localField: "reviewerId", foreignField: "_id", as: "reviewerDoc" },
        },
        { $unwind: { path: "$reviewerDoc", preserveNullAndEmptyArrays: true } },
        {
          $lookup: { from: "orders", localField: "orderId", foreignField: "_id", as: "orderDoc" },
        },
        { $unwind: { path: "$orderDoc", preserveNullAndEmptyArrays: true } },
        {
          $addFields: {
            reviewer: {
              id: { $toString: "$reviewerDoc._id" },
              name: "$reviewerDoc.name",
              email: "$reviewerDoc.email",
            },
            listing: { title: "$orderDoc.listingSnapshot.title" },
          },
        },
        { $project: { reviewerDoc: 0, orderDoc: 0 } },
      ])
      .toArray();
    res.json({
      success: true,
      reviews: reviews.map(serializeReview),
      pagination: { page, pageSize: limit, totalResults: total, totalPages: Math.ceil(total / limit) || 1 },
    });
  }),
);

router.delete(
  "/:id",
  verifyToken,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const reviewId = toObjectId(req.params.id, "review id");
    const deleted = await getDB().collection("reviews").findOneAndDelete({ _id: reviewId });
    if (!deleted) throw new AppError(404, "Review not found");
    res.json({ success: true, message: "Review removed" });
  }),
);

export default router;
