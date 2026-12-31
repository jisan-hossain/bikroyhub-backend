import { createRemoteJWKSet, jwtVerify } from "jose";
import { env } from "../config/env.js";
import { connectDB, getDB } from "../config/db.js";
import { AppError, isValidObjectId, serializeUser, toObjectId } from "../utils/helpers.js";

let remoteJwks = null;
let dbConnectPromise = null;

function getJwks() {
  if (!remoteJwks) {
    remoteJwks = createRemoteJWKSet(new URL(`${env.authUrl}/api/auth/jwks`));
  }
  return remoteJwks;
}

async function resolveDB() {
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

// Verifies the Better Auth JWT against the frontend's public JWKS.
// Roles are always loaded fresh from MongoDB rather than trusted from the token.
export async function verifyToken(req, res, next) {
  try {
    const header = req.headers.authorization || "";
    if (!header.startsWith("Bearer ")) {
      throw new AppError(401, "Authentication required");
    }
    const token = header.slice(7).trim();
    if (!token) throw new AppError(401, "Authentication required");

    let payload;
    try {
      const result = await jwtVerify(token, getJwks(), {
        issuer: env.authUrl,
        audience: env.authUrl,
      });
      payload = result.payload;
    } catch (error) {
      if (error?.name === "TypeError") {
        throw new AppError(503, "Authentication service is temporarily unavailable");
      }
      throw new AppError(401, "Invalid or expired session token");
    }

    const userId = payload.sub || payload.id;
    if (!userId) {
      throw new AppError(401, "Invalid session token");
    }

    const db = await resolveDB();
    const filter = isValidObjectId(userId)
      ? { $or: [{ _id: toObjectId(userId) }, { _id: String(userId) }] }
      : { _id: String(userId) };

    const user = await db.collection("user").findOne(filter);
    if (!user) throw new AppError(401, "User account not found");
    if (user.isBanned) throw new AppError(403, "Your account has been banned");

    req.user = serializeUser(user);
    req.auth = payload;
    next();
  } catch (error) {
    next(error);
  }
}

// For public routes that show extra data when a logged-in user is present.
export function optionalVerifyToken(req, res, next) {
  if (!req.headers.authorization?.startsWith("Bearer ")) return next();
  return verifyToken(req, res, (error) => {
    if (error) {
      req.user = null;
      return next();
    }
    next();
  });
}

export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return next(new AppError(401, "Authentication required"));
    if (!roles.includes(req.user.role)) {
      return next(new AppError(403, "You do not have permission to perform this action"));
    }
    next();
  };
}

export const requireAdmin = requireRole("admin");

export function requireApprovedSeller(req, res, next) {
  if (!req.user) return next(new AppError(401, "Authentication required"));
  if (req.user.role !== "seller" || req.user.sellerStatus !== "approved") {
    return next(new AppError(403, "Only approved sellers can perform this action"));
  }
  next();
}

export const requireBuyer = requireRole("user", "seller");