import { Router } from "express";
import { getDB } from "../../config/db.js";
import { AppError, asyncHandler, sanitizeText } from "../../utils/helpers.js";

const router = Router();

router.post(
  "/",
  asyncHandler(async (req, res) => {
    const name = sanitizeText(req.body?.name, 100);
    const email = sanitizeText(req.body?.email, 200).toLowerCase();
    const subject = sanitizeText(req.body?.subject, 150);
    const message = sanitizeText(req.body?.message, 3000);
    if (name.length < 2) throw new AppError(400, "Name must be at least 2 characters");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AppError(400, "Please enter a valid email address");
    if (subject.length < 2) throw new AppError(400, "Subject is required");
    if (message.length < 10) throw new AppError(400, "Message must be at least 10 characters");
    await getDB().collection("contactMessages").insertOne({
      name,
      email,
      subject,
      message,
      status: "new",
      createdAt: new Date(),
    });
    res.status(201).json({ success: true, message: "Message sent successfully. We will get back to you soon." });
  }),
);

export default router;
