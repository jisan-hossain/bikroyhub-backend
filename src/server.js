import app from "./app.js";
import { connectDB, closeDB } from "./config/db.js";
import { env } from "./config/env.js";

export async function start() {
  try {
    await connectDB();
    console.log("MongoDB connected");
  } catch (error) {
    console.error("MongoDB connection failed:", error.message);
    process.exit(1);
  }
  const server = app.listen(env.port, () => {
    console.log(`Bechedaw server listening on port ${env.port}`);
  });
  const shutdown = async () => {
    server.close(async () => {
      await closeDB();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (!process.env.VERCEL) {
  start();
}