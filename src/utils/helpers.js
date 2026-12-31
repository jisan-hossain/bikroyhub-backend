import { ObjectId } from "mongodb";

export class AppError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const asyncHandler = (handler) => (req, res, next) =>
  Promise.resolve(handler(req, res, next)).catch(next);

export const isValidObjectId = (value) =>
  value instanceof ObjectId ||
  (typeof value === "string" && /^[a-f\d]{24}$/i.test(value));

export function toObjectId(value, label = "id") {
  if (value instanceof ObjectId) return value;
  if (typeof value === "string" && /^[a-f\d]{24}$/i.test(value)) {
    return new ObjectId(value);
  }
  throw new AppError(400, `Invalid ${label}`);
}

export function parsePagination(query, defaultLimit = 12, maxLimit = 50) {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const limit = Math.min(
    maxLimit,
    Math.max(1, Number.parseInt(query.limit, 10) || defaultLimit),
  );
  return { page, limit, skip: (page - 1) * limit };
}

export function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function slugify(value) {
  return String(value)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function serializeUser(user) {
  if (!user) return null;
  return {
    id: (user._id || user.id).toString(),
    name: user.name || "",
    email: user.email || "",
    role: user.role || "user",
    sellerStatus: user.sellerStatus || "none",
    profileImage: user.profileImage || "",
    phone: user.phone || "",
    address: user.address || "",
    businessName: user.businessName || "",
    businessDescription: user.businessDescription || "",
    isBanned: Boolean(user.isBanned),
    createdAt: user.createdAt || null,
  };
}

export function serializeListing(listing, seller = null) {
  if (!listing) return null;
  return {
    _id: listing._id.toString(),
    title: listing.title,
    description: listing.description,
    images: listing.images || [],
    price: listing.price,
    categoryId: listing.categoryId?.toString?.() || listing.categoryId,
    condition: listing.condition,
    location: listing.location,
    sellerId: listing.sellerId?.toString?.() || listing.sellerId,
    status: listing.status,
    isFeatured: Boolean(listing.isFeatured),
    views: listing.views || 0,
    createdAt: listing.createdAt,
    updatedAt: listing.updatedAt,
    ...(seller
      ? {
          seller: {
            id: (seller._id || seller.id).toString(),
            name: seller.name || "",
            businessName: seller.businessName || "",
            profileImage: seller.profileImage || "",
          },
        }
      : {}),
  };
}

export function serializeOrder(order) {
  if (!order) return null;
  return {
    _id: order._id.toString(),
    orderId: order._id.toString(),
    buyerId: order.buyerId?.toString?.() || order.buyerId,
    sellerId: order.sellerId?.toString?.() || order.sellerId,
    listingId: order.listingId?.toString?.() || order.listingId,
    amount: order.amount,
    currency: order.currency || "bdt",
    status: order.status,
    paymentStatus: order.paymentStatus,
    shippingAddress: order.shippingAddress || null,
    listing: order.listing || order.listingSnapshot || null,
    buyer: order.buyer || null,
    seller: order.seller || null,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
}

export function serializePayment(payment) {
  if (!payment) return null;
  return {
    _id: payment._id.toString(),
    orderId: payment.orderId?.toString?.() || payment.orderId,
    userId: payment.userId?.toString?.() || payment.userId,
    buyerId: payment.buyerId?.toString?.() || payment.buyerId,
    sellerId: payment.sellerId?.toString?.() || payment.sellerId,
    listingId: payment.listingId?.toString?.() || payment.listingId,
    amount: payment.amount,
    currency: payment.currency || "bdt",
    method: payment.method || "stripe",
    status: payment.status,
    paymentStatus: payment.paymentStatus || payment.status,
    sessionId: payment.sessionId || null,
    transactionId: payment.transactionId || null,
    paymentIntentId: payment.paymentIntentId || null,
    customerEmail: payment.customerEmail || null,
    paymentDate: payment.paymentDate || null,
    gatewayResponse: payment.gatewayResponse || null,
    createdAt: payment.createdAt,
    updatedAt: payment.updatedAt,
  };
}

export function sanitizeText(value, max = 5000) {
  return String(value ?? "").trim().slice(0, max);
}
