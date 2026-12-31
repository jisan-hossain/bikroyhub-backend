import { Router } from "express";
import { getDB } from "../../config/db.js";
import { AppError, asyncHandler, sanitizeText } from "../../utils/helpers.js";

const router = Router();

router.post(
  "/",
  asyncHandler(async (req, res) => {
    const email = sanitizeText(req.body?.email, 200).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new AppError(400, "Please enter a valid email address");
    }
    const db = getDB();
    const existing = await db.collection("newsletterSubscribers").findOne({ email });
    if (existing) {
      return res.json({ success: true, message: "You are already subscribed" });
    }
    await db.collection("newsletterSubscribers").insertOne({ email, createdAt: new Date() });
    res.status(201).json({ success: true, message: "Subscribed successfully" });
  }),
);

export default router;
