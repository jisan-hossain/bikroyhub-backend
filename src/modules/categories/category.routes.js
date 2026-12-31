import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDB } from "../../config/db.js";
import { verifyToken, requireAdmin } from "../../middleware/auth.js";
import {
  AppError,
  asyncHandler,
  sanitizeText,
  slugify,
  toObjectId,
} from "../../utils/helpers.js";

const router = Router();

function serializeCategory(doc) {
  return {
    _id: doc._id.toString(),
    name: doc.name,
    slug: doc.slug,
    description: doc.description || "",
    image: doc.image || "",
    isActive: doc.isActive !== false,
    listingCount: doc.listingCount || 0,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

// Public: active categories with active listing counts.
router.get(
  "/",
  asyncHandler(async (req, res) => {
    const db = getDB();
    const counts = await db
      .collection("listings")
      .aggregate([
        { $match: { status: "active", deleted: { $ne: true } } },
        { $group: { _id: "$categoryId", count: { $sum: 1 } } },
      ])
      .toArray();
    const countMap = new Map(counts.map((row) => [row._id?.toString(), row.count]));
    const categories = await db
      .collection("categories")
      .find({ isActive: { $ne: false } })
      .sort({ name: 1 })
      .toArray();
    res.json({
      success: true,
      categories: categories.map((category) =>
        serializeCategory({ ...category, listingCount: countMap.get(category._id.toString()) || 0 }),
      ),
    });
  }),
);

router.get(
  "/admin/all",
  verifyToken,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const categories = await getDB().collection("categories").find().sort({ name: 1 }).toArray();
    res.json({ success: true, categories: categories.map(serializeCategory) });
  }),
);

router.post(
  "/",
  verifyToken,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const name = sanitizeText(req.body?.name, 60);
    const description = sanitizeText(req.body?.description, 500);
    const image = sanitizeText(req.body?.image, 500);
    const isActive = req.body?.isActive !== false;
    if (name.length < 2) throw new AppError(400, "Category name must be at least 2 characters");
    const slug = slugify(name);
    if (!slug) throw new AppError(400, "Category name must contain letters or numbers");
    if (image && !/^https?:\/\//i.test(image)) {
      throw new AppError(400, "Image must be a valid http(s) URL");
    }
    const db = getDB();
    const exists = await db.collection("categories").findOne({ slug });
    if (exists) throw new AppError(409, "A category with this name already exists");
    const now = new Date();
    const result = await db.collection("categories").insertOne({
      name,
      slug,
      description,
      image,
      isActive,
      createdAt: now,
      updatedAt: now,
    });
    res.status(201).json({
      success: true,
      message: "Category created",
      category: serializeCategory({ _id: result.insertedId, name, slug, description, image, isActive, createdAt: now }),
    });
  }),
);

router.patch(
  "/:id",
  verifyToken,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const _id = toObjectId(req.params.id, "category id");
    const updates = {};
    if (req.body?.name !== undefined) {
      const name = sanitizeText(req.body.name, 60);
      if (name.length < 2) throw new AppError(400, "Category name must be at least 2 characters");
      const slug = slugify(name);
      if (!slug) throw new AppError(400, "Category name must contain letters or numbers");
      updates.name = name;
      updates.slug = slug;
    }
    if (req.body?.description !== undefined) updates.description = sanitizeText(req.body.description, 500);
    if (req.body?.image !== undefined) {
      const image = sanitizeText(req.body.image, 500);
      if (image && !/^https?:\/\//i.test(image)) throw new AppError(400, "Image must be a valid http(s) URL");
      updates.image = image;
    }
    if (req.body?.isActive !== undefined) updates.isActive = Boolean(req.body.isActive);
    if (!Object.keys(updates).length) throw new AppError(400, "No valid fields to update");
    updates.updatedAt = new Date();

    const db = getDB();
    if (updates.slug) {
      const duplicate = await db.collection("categories").findOne({ slug: updates.slug, _id: { $ne: _id } });
      if (duplicate) throw new AppError(409, "A category with this name already exists");
    }
    const category = await db.collection("categories").findOneAndUpdate(
      { _id },
      { $set: updates },
      { returnDocument: "after" },
    );
    if (!category) throw new AppError(404, "Category not found");
    res.json({ success: true, message: "Category updated", category: serializeCategory(category) });
  }),
);

router.delete(
  "/:id",
  verifyToken,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const _id = toObjectId(req.params.id, "category id");
    const db = getDB();
    const category = await db.collection("categories").findOne({ _id });
    if (!category) throw new AppError(404, "Category not found");
    const referenced = await db.collection("listings").countDocuments({ categoryId: _id });
    if (referenced > 0) {
      throw new AppError(409, `Cannot delete: ${referenced} listing(s) still use this category`);
    }
    await db.collection("categories").deleteOne({ _id });
    res.json({ success: true, message: "Category deleted" });
  }),
);

export default router;
