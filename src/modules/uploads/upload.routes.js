import { Router } from "express";
import { env } from "../../config/env.js";
import { verifyToken } from "../../middleware/auth.js";
import { AppError, asyncHandler } from "../../utils/helpers.js";

const router = Router();

// Uploads a base64 data URL to ImgBB when IMGBB_API_KEY is configured.
router.post(
  "/",
  verifyToken,
  asyncHandler(async (req, res) => {
    if (!env.imgbbApiKey) {
      throw new AppError(
        503,
        "Image upload is not configured (IMGBB_API_KEY missing). Paste an image URL instead.",
        "IMGBB_NOT_CONFIGURED",
      );
    }
    const raw = String(req.body?.image || "");
    const base64 = raw.includes(",") ? raw.split(",")[1] : raw;
    if (!base64 || !/^[A-Za-z0-9+/=]+$/.test(base64)) {
      throw new AppError(400, "A valid base64 image is required");
    }
    if (base64.length > 8 * 1024 * 1024) throw new AppError(413, "Image is too large (max ~6MB)");

    const form = new URLSearchParams();
    form.append("image", base64);
    let response;
    try {
      response = await fetch(`https://api.imgbb.com/1/upload?key=${encodeURIComponent(env.imgbbApiKey)}`, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      throw new AppError(502, "Image upload service is temporarily unavailable");
    }
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.data?.url) {
      throw new AppError(502, data?.error?.message || "Image upload failed");
    }
    res.status(201).json({ success: true, url: data.data.url });
  }),
);

export default router;
