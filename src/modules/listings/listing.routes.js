import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDB } from "../../config/db.js";
import {
  verifyToken,
  optionalVerifyToken,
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
  serializeListing,
  toObjectId,
} from "../../utils/helpers.js";

const router = Router();

const CONDITIONS = ["new", "like-new", "used", "refurbished"];
const SORTS = {
  newest: { createdAt: -1 },
  price_asc: { price: 1 },
  price_desc: { price: -1 },
  popular: { views: -1 },
};

function parsePrice(value, label) {
  const price = Number(value);
  if (!Number.isFinite(price) || price <= 0 || price > 1_000_000_000) {
    throw new AppError(400, `${label} must be a valid positive number`);
  }
  return Math.round(price * 100) / 100;
}

function validateImages(value, { required = true } = {}) {
  if (value === undefined) {
    if (required) throw new AppError(400, "At least one image is required");
    return undefined;
  }
  if (!Array.isArray(value)) throw new AppError(400, "Images must be an array of URLs");
  const images = value
    .map((image) => sanitizeText(image, 500))
    .filter(Boolean);
  if (required && images.length === 0) throw new AppError(400, "At least one image is required");
  if (images.length > 8) throw new AppError(400, "A maximum of 8 images is allowed");
  for (const image of images) {
    if (!/^https?:\/\//i.test(image)) throw new AppError(400, "Each image must be a valid http(s) URL");
  }
  return [...new Set(images)];
}

async function addLookupData(db, listings) {
  const sellerIds = [...new Map(listings.map((item) => [item.sellerId.toString(), item.sellerId])).values()];
  const categoryIds = [...new Map(listings.map((item) => [item.categoryId.toString(), item.categoryId])).values()];
  const [sellers, categories] = await Promise.all([
    sellerIds.length
      ? db.collection("user").find({ _id: { $in: sellerIds } }).toArray()
      : [],
    categoryIds.length
      ? db.collection("categories").find({ _id: { $in: categoryIds } }).toArray()
      : [],
  ]);
  const sellerMap = new Map(sellers.map((seller) => [seller._id.toString(), seller]));
  const categoryMap = new Map(categories.map((category) => [category._id.toString(), category]));
  return listings.map((listing) => ({
    ...serializeListing(listing, sellerMap.get(listing.sellerId.toString())),
    categoryName: categoryMap.get(listing.categoryId.toString())?.name || "Uncategorized",
  }));
}

function buildSort(sortKey) {
  return SORTS[sortKey] || SORTS.newest;
}

// ---------- Public routes ----------

router.get(
  "/",
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query, 12, 50);
    const filter = { status: "active", deleted: { $ne: true } };
    const search = sanitizeText(req.query.search || req.query.q, 100);
    if (search) {
      const regex = new RegExp(escapeRegex(search), "i");
      filter.$or = [{ title: regex }, { description: regex }];
    }
    if (req.query.categoryId || req.query.category) {
      const value = String(req.query.categoryId || req.query.category);
      if (isValidObjectId(value)) {
        filter.categoryId = toObjectId(value, "category");
      } else {
        const category = await getDB().collection("categories").findOne({ slug: value });
        if (!category) return res.json({ success: true, listings: [], pagination: { page, pageSize: limit, totalResults: 0, totalPages: 0 } });
        filter.categoryId = category._id;
      }
    }
    const minPrice = Number(req.query.minPrice);
    const maxPrice = Number(req.query.maxPrice);
    if (req.query.minPrice !== undefined && req.query.minPrice !== "" && Number.isFinite(minPrice)) {
      filter.price = { ...(filter.price || {}), $gte: minPrice };
    }
    if (req.query.maxPrice !== undefined && req.query.maxPrice !== "" && Number.isFinite(maxPrice)) {
      filter.price = { ...(filter.price || {}), $lte: maxPrice };
    }
    if (req.query.condition) {
      if (!CONDITIONS.includes(req.query.condition)) throw new AppError(400, "Invalid condition filter");
      filter.condition = req.query.condition;
    }
    if (req.query.location) {
      filter.location = new RegExp(escapeRegex(sanitizeText(req.query.location, 80)), "i");
    }
    if (req.query.featured === "true") filter.isFeatured = true;
    if (req.query.sellerId && isValidObjectId(req.query.sellerId)) {
      filter.sellerId = toObjectId(req.query.sellerId, "seller id");
    }

    const db = getDB();
    const [listings, total] = await Promise.all([
      db.collection("listings").find(filter).sort(buildSort(req.query.sort)).skip(skip).limit(limit).toArray(),
      db.collection("listings").countDocuments(filter),
    ]);
    res.json({
      success: true,
      listings: await addLookupData(db, listings),
      pagination: {
        page,
        pageSize: limit,
        totalResults: total,
        totalPages: Math.ceil(total / limit) || 0,
      },
    });
  }),
);

// ---------- Seller routes ----------

router.get(
  "/seller/my",
  verifyToken,
  requireApprovedSeller,
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query, 20, 100);
    const filter = { sellerId: toObjectId(req.user.id), deleted: { $ne: true } };
    if (req.query.status) filter.status = sanitizeText(req.query.status, 20);
    const db = getDB();
    const [listings, total] = await Promise.all([
      db.collection("listings").find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      db.collection("listings").countDocuments(filter),
    ]);
    res.json({
      success: true,
      listings: await addLookupData(db, listings),
      pagination: { page, pageSize: limit, totalResults: total, totalPages: Math.ceil(total / limit) || 1 },
    });
  }),
);

router.post(
  "/",
  verifyToken,
  requireApprovedSeller,
  asyncHandler(async (req, res) => {
    const title = sanitizeText(req.body?.title, 120);
    const description = sanitizeText(req.body?.description, 5000);
    const location = sanitizeText(req.body?.location, 100);
    const condition = sanitizeText(req.body?.condition, 20).toLowerCase();
    if (title.length < 3) throw new AppError(400, "Title must be at least 3 characters");
    if (description.length < 10) throw new AppError(400, "Description must be at least 10 characters");
    if (location.length < 2) throw new AppError(400, "Location is required");
    if (!CONDITIONS.includes(condition)) throw new AppError(400, "Invalid condition");
    const price = parsePrice(req.body?.price, "Price");
    const images = validateImages(req.body?.images);
    const categoryId = toObjectId(req.body?.categoryId, "category id");
    const db = getDB();
    const category = await db.collection("categories").findOne({ _id: categoryId, isActive: { $ne: false } });
    if (!category) throw new AppError(400, "Selected category does not exist or is inactive");

    const now = new Date();
    const doc = {
      title,
      description,
      images,
      price,
      categoryId,
      condition,
      location,
      sellerId: toObjectId(req.user.id),
      status: "pending",
      isFeatured: false,
      views: 0,
      createdAt: now,
      updatedAt: now,
    };
    const result = await db.collection("listings").insertOne(doc);
    res.status(201).json({
      success: true,
      message: "Listing submitted for admin review",
      listing: serializeListing({ ...doc, _id: result.insertedId }),
    });
  }),
);

// ---------- Admin routes (must be before /:id) ----------

router.get(
  "/admin/all",
  verifyToken,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query, 20, 100);
    const filter = { deleted: { $ne: true } };
    const search = sanitizeText(req.query.search || req.query.q, 100);
    if (search) {
      const regex = new RegExp(escapeRegex(search), "i");
      filter.$or = [{ title: regex }, { description: regex }, { location: regex }];
    }
    if (req.query.status) filter.status = sanitizeText(req.query.status, 20);
    if (req.query.condition) filter.condition = sanitizeText(req.query.condition, 20);
    if (req.query.categoryId && isValidObjectId(req.query.categoryId)) {
      filter.categoryId = toObjectId(req.query.categoryId, "category id");
    }
    const db = getDB();
    const [listings, total] = await Promise.all([
      db.collection("listings").find(filter).sort(buildSort(req.query.sort)).skip(skip).limit(limit).toArray(),
      db.collection("listings").countDocuments(filter),
    ]);
    res.json({
      success: true,
      listings: await addLookupData(db, listings),
      pagination: { page, pageSize: limit, totalResults: total, totalPages: Math.ceil(total / limit) || 1 },
    });
  }),
);

router.patch(
  "/:id/status",
  verifyToken,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const listingId = toObjectId(req.params.id, "listing id");
    const status = sanitizeText(req.body?.status, 20).toLowerCase();
    if (!["pending", "active", "rejected"].includes(status)) {
      throw new AppError(400, "Status must be pending, active or rejected");
    }
    const rejectionReason = sanitizeText(req.body?.rejectionReason, 500);
    const db = getDB();
    const listing = await db.collection("listings").findOne({ _id: listingId, deleted: { $ne: true } });
    if (!listing) throw new AppError(404, "Listing not found");
    if (listing.status === "sold") throw new AppError(409, "Sold listings cannot be moderated");
    const updated = await db.collection("listings").findOneAndUpdate(
      { _id: listingId },
      { $set: { status, rejectionReason: status === "rejected" ? rejectionReason : "", updatedAt: new Date() } },
      { returnDocument: "after" },
    );
    await createNotification({
      userId: listing.sellerId,
      type: "listing",
      title: status === "active" ? "Listing approved" : status === "rejected" ? "Listing rejected" : "Listing moved to pending",
      message:
        status === "active"
          ? `Your listing "${listing.title}" is now live.`
          : status === "rejected"
            ? rejectionReason || `Your listing "${listing.title}" was rejected.`
            : `Your listing "${listing.title}" is under review.`,
      link: "/dashboard/seller/listings",
    });
    res.json({ success: true, message: `Listing ${status}`, listing: serializeListing(updated) });
  }),
);

router.patch(
  "/:id/feature",
  verifyToken,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const listingId = toObjectId(req.params.id, "listing id");
    const isFeatured = Boolean(req.body?.isFeatured);
    const db = getDB();
    const listing = await db.collection("listings").findOne({ _id: listingId, deleted: { $ne: true } });
    if (!listing) throw new AppError(404, "Listing not found");
    if (listing.status !== "active") throw new AppError(400, "Only active listings can be featured");
    const updated = await db.collection("listings").findOneAndUpdate(
      { _id: listingId },
      { $set: { isFeatured, updatedAt: new Date() } },
      { returnDocument: "after" },
    );
    res.json({ success: true, message: isFeatured ? "Listing featured" : "Listing unfeatured", listing: serializeListing(updated) });
  }),
);

// ---------- Listing detail ----------

router.get(
  "/:id",
  optionalVerifyToken,
  asyncHandler(async (req, res) => {
    const listingId = toObjectId(req.params.id, "listing id");
    const db = getDB();
    const existing = await db.collection("listings").findOne({ _id: listingId, deleted: { $ne: true } });
    if (!existing) throw new AppError(404, "Listing not found");
    const isOwner = req.user?.id === existing.sellerId.toString();
    const isAdmin = req.user?.role === "admin";
    // Active and sold listings are public (sold ones remain viewable with a sold
    // banner and their reviews). Pending/rejected drafts stay private to owner/admin.
    const publiclyVisible = existing.status === "active" || existing.status === "sold";
    if (!publiclyVisible && !isOwner && !isAdmin) {
      throw new AppError(404, "Listing not found");
    }
    const listing = existing.status === "active"
      ? await db.collection("listings").findOneAndUpdate(
          { _id: listingId },
          { $inc: { views: 1 } },
          { returnDocument: "after" },
        )
      : existing;
    const [withData] = await addLookupData(db, [listing]);
    res.json({ success: true, listing: withData });
  }),
);

router.patch(
  "/:id",
  verifyToken,
  requireApprovedSeller,
  asyncHandler(async (req, res) => {
    const listingId = toObjectId(req.params.id, "listing id");
    const db = getDB();
    const listing = await db.collection("listings").findOne({ _id: listingId, deleted: { $ne: true } });
    if (!listing) throw new AppError(404, "Listing not found");
    if (listing.sellerId.toString() !== req.user.id) {
      throw new AppError(403, "You can only edit your own listings");
    }
    if (listing.status === "sold") throw new AppError(409, "Sold listings cannot be edited");
    const activeOrder = await db.collection("orders").findOne({
      listingId,
      status: { $in: ["pending", "confirmed", "shipped", "delivered"] },
    });
    if (activeOrder) throw new AppError(409, "This listing has an active order and cannot be edited");

    const updates = {};
    if (req.body?.title !== undefined) {
      const title = sanitizeText(req.body.title, 120);
      if (title.length < 3) throw new AppError(400, "Title must be at least 3 characters");
      updates.title = title;
    }
    if (req.body?.description !== undefined) {
      const description = sanitizeText(req.body.description, 5000);
      if (description.length < 10) throw new AppError(400, "Description must be at least 10 characters");
      updates.description = description;
    }
    if (req.body?.location !== undefined) {
      const location = sanitizeText(req.body.location, 100);
      if (location.length < 2) throw new AppError(400, "Location is required");
      updates.location = location;
    }
    if (req.body?.condition !== undefined) {
      const condition = sanitizeText(req.body.condition, 20).toLowerCase();
      if (!CONDITIONS.includes(condition)) throw new AppError(400, "Invalid condition");
      updates.condition = condition;
    }
    if (req.body?.price !== undefined) updates.price = parsePrice(req.body.price, "Price");
    if (req.body?.images !== undefined) updates.images = validateImages(req.body.images, { required: false });
    if (req.body?.categoryId !== undefined) {
      const categoryId = toObjectId(req.body.categoryId, "category id");
      const category = await db.collection("categories").findOne({ _id: categoryId, isActive: { $ne: false } });
      if (!category) throw new AppError(400, "Selected category does not exist or is inactive");
      updates.categoryId = categoryId;
    }
    if (!Object.keys(updates).length) throw new AppError(400, "No valid fields to update");

    updates.status = "pending";
    updates.rejectionReason = "";
    updates.updatedAt = new Date();
    const updated = await db.collection("listings").findOneAndUpdate(
      { _id: listingId },
      { $set: updates },
      { returnDocument: "after" },
    );
    res.json({ success: true, message: "Listing updated and submitted for review", listing: serializeListing(updated) });
  }),
);

// Soft delete keeps historical orders intact.
router.delete(
  "/:id",
  verifyToken,
  asyncHandler(async (req, res) => {
    const listingId = toObjectId(req.params.id, "listing id");
    const db = getDB();
    const listing = await db.collection("listings").findOne({ _id: listingId, deleted: { $ne: true } });
    if (!listing) throw new AppError(404, "Listing not found");
    const isAdmin = req.user.role === "admin";
    const isOwner =
      req.user.role === "seller" &&
      req.user.sellerStatus === "approved" &&
      listing.sellerId.toString() === req.user.id;
    if (!isAdmin && !isOwner) throw new AppError(403, "You can only delete your own listings");
    if (!isAdmin && listing.status === "sold") throw new AppError(409, "Sold listings cannot be deleted");

    await db.collection("listings").updateOne(
      { _id: listingId },
      { $set: { deleted: true, deletedAt: new Date(), updatedAt: new Date() } },
    );
    if (isAdmin) {
      await createNotification({
        userId: listing.sellerId,
        type: "listing",
        title: "Listing removed",
        message: `Your listing "${listing.title}" was removed by an admin.`,
        link: "/dashboard/seller/listings",
      });
    }
    res.json({ success: true, message: "Listing deleted" });
  }),
);

export default router;
