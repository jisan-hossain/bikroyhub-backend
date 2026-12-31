import app from "./src/app.js";

if (!process.env.VERCEL) {
  await import("./src/server.js");
}

export default app;