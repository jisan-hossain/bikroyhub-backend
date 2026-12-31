import { Router } from "express";
import { getDB } from "../../config/db.js";
import { verifyToken } from "../../middleware/auth.js";
import {
  AppError,
  asyncHandler,
  serializeListing,
  toObjectId,
} from "../../utils/helpers.js";

const router = Router();
router.use(verifyToken);

router.get(
  "/",
  asyncHandler(async (req, res) => {
    const db = getDB();
    const user = await db.collection("user").findOne({ _id: toObjectId(req.user.id) });
    const ids = (user?.wishlist || []).map((id) => id.toString()).filter((id) => /^[a-f\d]{24}$/i.test(id));
    if (!ids.length) return res.json({ success: true, listings: [] });
    const listings = await db
      .collection("listings")
      .find({ _id: { $in: ids.map((id) => toObjectId(id)) }, deleted: { $ne: true } })
      .toArray();
    const order = new Map(ids.map((id, index) => [id, index]));
    listings.sort((a, b) => order.get(a._id.toString()) - order.get(b._id.toString()));
    res.json({ success: true, listings: listings.map((listing) => serializeListing(listing)) });
  }),
);

router.post(
  "/:listingId",
  asyncHandler(async (req, res) => {
    const listingId = toObjectId(req.params.listingId, "listing id");
    const db = getDB();
    const listing = await db.collection("listings").findOne({ _id: listingId, deleted: { $ne: true } });
    if (!listing) throw new AppError(404, "Listing not found");
    if (listing.status !== "active") throw new AppError(400, "Only active listings can be saved");
    await db.collection("user").updateOne(
      { _id: toObjectId(req.user.id) },
      { $addToSet: { wishlist: listingId }, $set: { updatedAt: new Date() } },
    );
    res.json({ success: true, message: "Added to wishlist" });
  }),
);

router.delete(
  "/:listingId",
  asyncHandler(async (req, res) => {
    const listingId = toObjectId(req.params.listingId, "listing id");
    await getDB().collection("user").updateOne(
      { _id: toObjectId(req.user.id) },
      { $pull: { wishlist: listingId }, $set: { updatedAt: new Date() } },
    );
    res.json({ success: true, message: "Removed from wishlist" });
  }),
);

export default router;
