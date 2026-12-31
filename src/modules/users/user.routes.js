import { Router } from "express";
import { getDB } from "../../config/db.js";
import { verifyToken, requireAdmin } from "../../middleware/auth.js";
import { createNotification } from "../../utils/notifications.js";
import {
  AppError,
  asyncHandler,
  escapeRegex,
  parsePagination,
  sanitizeText,
  serializeUser,
  toObjectId,
} from "../../utils/helpers.js";

const router = Router();

router.get("/me", verifyToken, (req, res) => {
  res.json({ success: true, user: req.user });
});

// Users can only edit their own public profile fields.
router.patch(
  "/me",
  verifyToken,
  asyncHandler(async (req, res) => {
    const updates = {};
    if (req.body?.name !== undefined) {
      const name = sanitizeText(req.body.name, 80);
      if (name.length < 2) throw new AppError(400, "Name must be at least 2 characters");
      updates.name = name;
    }
    if (req.body?.profileImage !== undefined) {
      const image = sanitizeText(req.body.profileImage, 500);
      if (image && !/^https?:\/\//i.test(image)) throw new AppError(400, "Profile image must be a valid http(s) URL");
      updates.profileImage = image;
    }
    if (req.body?.phone !== undefined) updates.phone = sanitizeText(req.body.phone, 30);
    if (req.body?.address !== undefined) updates.address = sanitizeText(req.body.address, 300);
    if (req.body?.businessName !== undefined) updates.businessName = sanitizeText(req.body.businessName, 120);
    if (req.body?.businessDescription !== undefined) {
      updates.businessDescription = sanitizeText(req.body.businessDescription, 1000);
    }
    if (!Object.keys(updates).length) throw new AppError(400, "No valid fields to update");
    updates.updatedAt = new Date();

    const user = await getDB()
      .collection("user")
      .findOneAndUpdate(
        { _id: toObjectId(req.user.id) },
        { $set: updates },
        { returnDocument: "after" },
      );
    if (!user) throw new AppError(404, "User not found");
    res.json({ success: true, message: "Profile updated", user: serializeUser(user) });
  }),
);

router.get(
  "/",
  verifyToken,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query, 20, 100);
    const filter = {};
    const search = sanitizeText(req.query.search || req.query.q, 100);
    if (search) {
      const regex = new RegExp(escapeRegex(search), "i");
      filter.$or = [{ name: regex }, { email: regex }];
    }
    if (req.query.role) filter.role = sanitizeText(req.query.role, 20);
    if (req.query.banned === "true") filter.isBanned = true;
    if (req.query.banned === "false") filter.isBanned = { $ne: true };

    const collection = getDB().collection("user");
    const [users, total] = await Promise.all([
      collection.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      collection.countDocuments(filter),
    ]);
    res.json({
      success: true,
      users: users.map(serializeUser),
      pagination: { page, pageSize: limit, totalResults: total, totalPages: Math.ceil(total / limit) || 1 },
    });
  }),
);

router.get(
  "/:id",
  verifyToken,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const user = await getDB()
      .collection("user")
      .findOne({ _id: toObjectId(req.params.id, "user id") });
    if (!user) throw new AppError(404, "User not found");
    res.json({ success: true, user: serializeUser(user) });
  }),
);

router.patch(
  "/:id/ban",
  verifyToken,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const userId = toObjectId(req.params.id, "user id");
    const isBanned = Boolean(req.body?.isBanned);
    if (req.user.id === userId.toString()) throw new AppError(400, "You cannot ban your own account");
    const db = getDB();
    const target = await db.collection("user").findOne({ _id: userId });
    if (!target) throw new AppError(404, "User not found");
    if (target.role === "admin") throw new AppError(400, "Admin accounts cannot be banned");
    await db.collection("user").updateOne({ _id: userId }, { $set: { isBanned, updatedAt: new Date() } });
    if (isBanned) {
      await db.collection("session").deleteMany({ userId: { $in: [userId, userId.toString()] } });
    }
    await createNotification({
      userId,
      type: "account",
      title: isBanned ? "Account banned" : "Account restored",
      message: isBanned ? "Your account has been banned by an admin." : "Your account has been restored.",
    });
    const user = await db.collection("user").findOne({ _id: userId });
    res.json({ success: true, message: isBanned ? "User banned" : "User unbanned", user: serializeUser(user) });
  }),
);

router.patch(
  "/:id/promote",
  verifyToken,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const userId = toObjectId(req.params.id, "user id");
    const db = getDB();
    const target = await db.collection("user").findOne({ _id: userId });
    if (!target) throw new AppError(404, "User not found");
    if (target.role === "admin") throw new AppError(400, "Admin cannot be changed to seller");
    if (target.role === "seller" && target.sellerStatus === "approved") {
      throw new AppError(400, "User is already an approved seller");
    }
    await db.collection("user").updateOne(
      { _id: userId },
      { $set: { role: "seller", sellerStatus: "approved", updatedAt: new Date() } },
    );
    await createNotification({
      userId,
      type: "seller_application",
      title: "Seller account approved",
      message: "You have been promoted to an approved seller.",
      link: "/dashboard/seller",
    });
    const user = await db.collection("user").findOne({ _id: userId });
    res.json({ success: true, message: "User promoted to seller", user: serializeUser(user) });
  }),
);

export default router;
