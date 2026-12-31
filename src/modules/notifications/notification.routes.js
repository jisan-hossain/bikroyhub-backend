import { Router } from "express";
import { getDB } from "../../config/db.js";
import { verifyToken } from "../../middleware/auth.js";
import { AppError, asyncHandler, toObjectId } from "../../utils/helpers.js";

const router = Router();
router.use(verifyToken);

function serializeNotification(doc) {
  return {
    _id: doc._id.toString(),
    type: doc.type,
    title: doc.title,
    message: doc.message,
    link: doc.link || null,
    read: Boolean(doc.read),
    createdAt: doc.createdAt,
  };
}

router.get(
  "/",
  asyncHandler(async (req, res) => {
    const userId = toObjectId(req.user.id);
    const notifications = await getDB()
      .collection("notifications")
      .find({ userId })
      .sort({ createdAt: -1 })
      .limit(30)
      .toArray();
    const unreadCount = await getDB().collection("notifications").countDocuments({ userId, read: false });
    res.json({ success: true, notifications: notifications.map(serializeNotification), unreadCount });
  }),
);

router.patch(
  "/:id/read",
  asyncHandler(async (req, res) => {
    const userId = toObjectId(req.user.id);
    const notification = await getDB().collection("notifications").findOneAndUpdate(
      { _id: toObjectId(req.params.id, "notification id"), userId },
      { $set: { read: true } },
      { returnDocument: "after" },
    );
    if (!notification) throw new AppError(404, "Notification not found");
    res.json({ success: true, notification: serializeNotification(notification) });
  }),
);

router.patch(
  "/read-all",
  asyncHandler(async (req, res) => {
    await getDB()
      .collection("notifications")
      .updateMany({ userId: toObjectId(req.user.id), read: false }, { $set: { read: true } });
    res.json({ success: true, message: "All notifications marked as read" });
  }),
);

export default router;
