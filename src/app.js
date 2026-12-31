import express from "express";
import cors from "cors";
import { rateLimit } from "express-rate-limit";
import { env, getAllowedOrigins, getStripeMode } from "./config/env.js";
import { connectDB, getDB } from "./config/db.js";
import { notFound, errorHandler } from "./middleware/error.js";
import { asyncHandler } from "./utils/helpers.js";

import categoryRoutes from "./modules/categories/category.routes.js";
import userRoutes from "./modules/users/user.routes.js";
import sellerApplicationRoutes from "./modules/sellerApplications/application.routes.js";
import listingRoutes from "./modules/listings/listing.routes.js";
import orderRoutes from "./modules/orders/order.routes.js";
import paymentRoutes from "./modules/payments/payment.routes.js";
import reviewRoutes from "./modules/reviews/review.routes.js";
import wishlistRoutes from "./modules/wishlist/wishlist.routes.js";
import notificationRoutes from "./modules/notifications/notification.routes.js";
import dashboardRoutes from "./modules/dashboard/dashboard.routes.js";
import assistantRoutes from "./modules/ai/assistant.routes.js";
import uploadRoutes from "./modules/uploads/upload.routes.js";
import newsletterRoutes from "./modules/newsletter/newsletter.routes.js";
import contactRoutes from "./modules/contact/contact.routes.js";

const app = express();

const configuredOrigins = getAllowedOrigins();
const fallbackOrigins = [
  "https://bikroyhub-frontend.vercel.app",
  "https://bikroyhub-frontend-q5fdlbnrn-mdjisan400000-9634.vercel.app",
  "http://localhost:3000",
];
const allowedOrigins = new Set([...configuredOrigins, ...fallbackOrigins]);

const isAllowedVercelPreview = (origin) => {
  try {
    const { hostname, protocol } = new URL(origin);
    return (
      protocol === "https:" &&
      hostname.endsWith(".vercel.app") &&
      hostname.startsWith("bikroyhub-frontend")
    );
  } catch {
    return false;
  }
};

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.has(origin) || isAllowedVercelPreview(origin)) {
        return callback(null, true);
      }
      return callback(new Error("Origin not allowed by CORS"));
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  }),
);
app.use(express.json({ limit: "10mb" }));

// Cache DB connection promise across warm serverless invocations.
let dbConnectPromise = null;
async function ensureDB() {
  try {
    return getDB();
  } catch {
    if (!dbConnectPromise) {
      dbConnectPromise = connectDB().catch((err) => {
        dbConnectPromise = null;
        throw err;
      });
    }
    await dbConnectPromise;
    return getDB();
  }
}

app.use(
  asyncHandler(async (req, res, next) => {
    if (req.method === "OPTIONS" || req.path === "/" || req.path === "/api/health") {
      return next();
    }
    await ensureDB();
    next();
  }),
);

const aiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { success: false, message: "Too many assistant requests. Please wait a minute." },
});
const paymentLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { success: false, message: "Too many payment requests. Please wait a minute." },
});

app.get("/", (req, res) => {
  res.json({ success: true, message: "Bechedaw.com API is running" });
});

app.get("/api/health", async (req, res) => {
  let database = false;
  let dbError = null;
  try {
    await ensureDB();
    database = Boolean(getDB());
  } catch (err) {
    database = false;
    dbError = err?.message || String(err);
  }
  res.json({
    success: true,
    status: "ok",
    database: database ? "connected" : "not-connected",
    dbError,
    stripeMode: getStripeMode(),
    stripeConfigured: Boolean(env.stripeSecretKey),
    geminiConfigured: Boolean(env.geminiApiKey),
    imgbbConfigured: Boolean(env.imgbbApiKey),
    timestamp: new Date().toISOString(),
  });
});

// Backward-compatible route from the old skeleton.
app.get(
  "/products",
  asyncHandler(async (req, res) => {
    const db = await ensureDB();
    const products = await db
      .collection("listings")
      .find({ status: "active", deleted: { $ne: true } })
      .sort({ createdAt: -1 })
      .limit(50)
      .toArray();
    res.json(products.map((product) => ({ ...product, _id: product._id.toString() })));
  }),
);

app.use("/api/categories", categoryRoutes);
app.use("/api/users", userRoutes);
app.use("/api/seller-applications", sellerApplicationRoutes);
app.use("/api/listings", listingRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/payments", paymentLimiter, paymentRoutes);
app.use("/api/reviews", reviewRoutes);
app.use("/api/wishlist", wishlistRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/ai", aiLimiter, assistantRoutes);
app.use("/api/uploads", uploadRoutes);
app.use("/api/newsletter", newsletterRoutes);
app.use("/api/contact", contactRoutes);

app.use(notFound);
app.use(errorHandler);

export default app;