
import crypto from "node:crypto";
import { MongoClient } from "mongodb";
import { env } from "../src/config/env.js";

const email = (
  process.env.ADMIN_EMAIL ||
  `admin.bikroyhub+${crypto.randomBytes(3).toString("hex")}@example.com`
).toLowerCase();

const password =
  process.env.ADMIN_PASSWORD ||
  `Admin#${crypto.randomBytes(8).toString("base64url")}`;

async function run() {
  const client = new MongoClient(env.mongoUri);
  await client.connect();

  try {
    const db = client.db(env.dbName);
    const users = db.collection("user");
    const now = new Date();

    const existing = await users.findOne({ email });

    if (existing) {
      await users.updateOne(
        { _id: existing._id },
        {
          $set: {
            role: "admin",
            emailVerified: true,
            isBanned: false,
            updatedAt: now,
          },
        },
      );
      console.log("Existing user promoted to admin:");
      console.log(`- Admin Email: ${email}`);
      console.log(`- Admin Password: (keep the password you originally set for this account)`);
      return;
    }

    await users.insertOne({
      name: "BikroyHub Admin",
      email,
      emailVerified: true,
      image: null,
      role: "admin",
      isBanned: false,
      createdAt: now,
      updatedAt: now,
    });

    console.log("Admin user record created in MongoDB (Better Auth 'user' collection):");
    console.log(`- Admin Email: ${email}`);
    console.log(`- Admin Password: ${password}`);
    console.log("Note: If email/password sign-in rejects this record, sign up once on the frontend with this email & password, then re-run this script to promote role to 'admin'.");
  } finally {
    await client.close();
  }
}

run().catch((err) => {
  console.error("Failed to create admin:", err);
  process.exit(1);
});

