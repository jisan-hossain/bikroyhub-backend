import { MongoClient } from "mongodb";
import { env } from "./env.js";

let client = null;
let db = null;

export function getDB() {
  if (!db) throw new Error("Database is not connected yet");
  return db;
}

export function getClient() {
  return client;
}

async function ensureIndexes(database) {
  await Promise.all([
    database.collection("categories").createIndex({ slug: 1 }, { unique: true }),
    database.collection("listings").createIndex({ status: 1, createdAt: -1 }),
    database.collection("listings").createIndex({ sellerId: 1, createdAt: -1 }),
    database.collection("listings").createIndex({ status: 1, price: 1 }),
    database.collection("listings").createIndex({ status: 1, categoryId: 1 }),
    database.collection("listings").createIndex({ status: 1, isFeatured: -1, createdAt: -1 }),
    database.collection("orders").createIndex({ buyerId: 1, createdAt: -1 }),
    database.collection("orders").createIndex({ sellerId: 1, createdAt: -1 }),
    database.collection("orders").createIndex({ listingId: 1 }),
    database.collection("orders").createIndex({ paymentStatus: 1, status: 1 }),
    // One payment per order, and one Stripe transaction per payment.
    database.collection("payments").createIndex({ orderId: 1 }, { unique: true }),
    database
      .collection("payments")
      .createIndex(
        { sessionId: 1 },
        { unique: true, partialFilterExpression: { sessionId: { $type: "string" } } },
      ),
    database
      .collection("payments")
      .createIndex(
        { transactionId: 1 },
        { unique: true, partialFilterExpression: { transactionId: { $type: "string" } } },
      ),
    database.collection("payments").createIndex({ userId: 1, createdAt: -1 }),
    database.collection("payments").createIndex({ sellerId: 1, createdAt: -1 }),
    database.collection("reviews").createIndex({ orderId: 1 }, { unique: true }),
    database.collection("reviews").createIndex({ sellerId: 1, createdAt: -1 }),
    database.collection("reviews").createIndex({ listingId: 1, createdAt: -1 }),
    database.collection("sellerApplications").createIndex({ userId: 1, createdAt: -1 }),
    database.collection("sellerApplications").createIndex({ status: 1, createdAt: -1 }),
    database.collection("notifications").createIndex({ userId: 1, read: 1, createdAt: -1 }),
    database.collection("newsletterSubscribers").createIndex({ email: 1 }, { unique: true }),
  ]);
}

export async function connectDB() {
  if (db) return db;
  client = new MongoClient(env.mongoUri);
  await client.connect();
  db = client.db(env.dbName);
  await ensureIndexes(db);
  return db;
}

export async function closeDB() {
  if (client) await client.close();
  client = null;
  db = null;
}
