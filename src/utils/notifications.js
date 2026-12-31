import { getDB } from "../config/db.js";
import { toObjectId } from "./helpers.js";

// Notifications must never break the main operation if inserting one fails.
export async function createNotification({ userId, type, title, message, link = null }) {
  try {
    if (!userId) return;
    await getDB().collection("notifications").insertOne({
      userId: toObjectId(userId),
      type,
      title,
      message,
      link,
      read: false,
      createdAt: new Date(),
    });
  } catch (error) {
    console.error("[notification error]", error.message);
  }
}
