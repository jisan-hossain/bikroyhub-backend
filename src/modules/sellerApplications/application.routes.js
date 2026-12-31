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

function serializeApplication(app) {
  return {
    _id: app._id.toString(),
    userId: app.userId?.toString?.() || app.userId,
    businessName: app.businessName,
    businessDescription: app.businessDescription,
    nidOrDocument: app.nidOrDocument,
    status: app.status,
    reviewNote: app.reviewNote || "",
    reviewedBy: app.reviewedBy?.toString?.() || null,
    reviewedAt: app.reviewedAt || null,
    createdAt: app.createdAt,
    ...(app.user ? { user: app.user } : {}),
  };
}

router.post(
  "/",
  verifyToken,
  asyncHandler(async (req, res) => {
    if (req.user.role === "admin") throw new AppError(400, "Admins cannot apply as sellers");
    if (req.user.role === "seller" && req.user.sellerStatus === "approved") {
      throw new AppError(409, "You are already an approved seller");
    }
    const businessName = sanitizeText(req.body?.businessName, 120);
    const businessDescription = sanitizeText(req.body?.businessDescription, 1000);
    const nidOrDocument = sanitizeText(req.body?.nidOrDocument, 1000);
    if (businessName.length < 2) throw new AppError(400, "Business name must be at least 2 characters");
    if (businessDescription.length < 10) {
      throw new AppError(400, "Business description must be at least 10 characters");
    }
    if (nidOrDocument.length < 3) throw new AppError(400, "NID or document link is required");

    const db = getDB();
    const userId = toObjectId(req.user.id);
    const pending = await db.collection("sellerApplications").findOne({ userId, status: "pending" });
    if (pending) throw new AppError(409, "You already have a pending seller application");

    const now = new Date();
    const doc = {
      userId,
      businessName,
      businessDescription,
      nidOrDocument,
      status: "pending",
      reviewedBy: null,
      reviewedAt: null,
      reviewNote: "",
      createdAt: now,
      updatedAt: now,
    };
    const result = await db.collection("sellerApplications").insertOne(doc);
    // Re-applying resets a previous rejection back to pending review.
    await db.collection("user").updateOne(
      { _id: userId },
      { $set: { sellerStatus: "pending", updatedAt: now } },
    );
    res.status(201).json({
      success: true,
      message: "Seller application submitted. Admin review is pending.",
      application: serializeApplication({ ...doc, _id: result.insertedId }),
    });
  }),
);

router.get(
  "/me",
  verifyToken,
  asyncHandler(async (req, res) => {
    const applications = await getDB()
      .collection("sellerApplications")
      .find({ userId: toObjectId(req.user.id) })
      .sort({ createdAt: -1 })
      .toArray();
    res.json({ success: true, applications: applications.map(serializeApplication) });
  }),
);

router.get(
  "/",
  verifyToken,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query, 20, 100);
    const filter = {};
    if (req.query.status) filter.status = sanitizeText(req.query.status, 20);

    const db = getDB();
    const total = await db.collection("sellerApplications").countDocuments(filter);
    const applications = await db
      .collection("sellerApplications")
      .find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .toArray();
    const userIds = [...new Set(applications.map((app) => app.userId.toString()))];
    const users = await db
      .collection("user")
      .find({ _id: { $in: userIds.map((id) => toObjectId(id)) } })
      .toArray();
    const userMap = new Map(
      users.map((user) => [
        user._id.toString(),
        {
          id: user._id.toString(),
          name: user.name,
          email: user.email,
          role: user.role || "user",
          sellerStatus: user.sellerStatus || "none",
          profileImage: user.profileImage || "",
        },
      ]),
    );
    res.json({
      success: true,
      applications: applications.map((app) =>
        serializeApplication({ ...app, user: userMap.get(app.userId.toString()) || null }),
      ),
      pagination: { page, pageSize: limit, totalResults: total, totalPages: Math.ceil(total / limit) || 1 },
    });
  }),
);

router.patch(
  "/:id/review",
  verifyToken,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const applicationId = toObjectId(req.params.id, "application id");
    const status = sanitizeText(req.body?.status, 20).toLowerCase();
    if (!["approved", "rejected"].includes(status)) {
      throw new AppError(400, "Status must be approved or rejected");
    }
    const reviewNote = sanitizeText(req.body?.reviewNote, 500);
    const db = getDB();
    const application = await db.collection("sellerApplications").findOne({ _id: applicationId });
    if (!application) throw new AppError(404, "Application not found");
    if (application.status !== "pending") throw new AppError(409, "Application has already been reviewed");

    const now = new Date();
    const updated = await db.collection("sellerApplications").findOneAndUpdate(
      { _id: applicationId, status: "pending" },
      {
        $set: {
          status,
          reviewNote,
          reviewedBy: toObjectId(req.user.id),
          reviewedAt: now,
          updatedAt: now,
        },
      },
      { returnDocument: "after" },
    );
    if (!updated) throw new AppError(409, "Application has already been reviewed");

    if (status === "approved") {
      await db.collection("user").updateOne(
        { _id: application.userId },
        {
          $set: {
            role: "seller",
            sellerStatus: "approved",
            businessName: application.businessName,
            businessDescription: application.businessDescription,
            updatedAt: now,
          },
        },
      );
    } else {
      await db.collection("user").updateOne(
        { _id: application.userId },
        { $set: { sellerStatus: "rejected", updatedAt: now } },
      );
    }

    await createNotification({
      userId: application.userId,
      type: "seller_application",
      title: status === "approved" ? "Seller application approved" : "Seller application rejected",
      message:
        status === "approved"
          ? "You can now create listings and access the seller dashboard."
          : reviewNote || "Your seller application was rejected.",
      link: status === "approved" ? "/dashboard/seller" : "/become-seller",
    });

    res.json({
      success: true,
      message: `Application ${status}`,
      application: serializeApplication(updated),
    });
  }),
);

export default router;
