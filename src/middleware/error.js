import { AppError } from "../utils/helpers.js";

export function notFound(req, res) {
  res.status(404).json({
    success: false,
    message: `Route not found: ${req.method} ${req.originalUrl}`,
  });
}

export function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);

  let status = err.status || 500;
  let message = err.message || "Internal server error";

  if (err.code === 11000) {
    status = 409;
    message = "A record with the same unique value already exists";
  } else if (err.name === "SyntaxError" && "body" in err) {
    status = 400;
    message = "Invalid JSON body";
  } else if (err.type === "StripeAuthenticationError") {
    status = 502;
    message = "Payment provider configuration error. Check STRIPE_SECRET_KEY.";
  } else if (err.type === "StripeInvalidRequestError") {
    status = 400;
    message = err.message || "Invalid payment request";
  } else if (
    err.type === "StripeAPIError" ||
    err.type === "StripeConnectionError" ||
    err.type === "StripeRateLimitError"
  ) {
    status = 502;
    message = "Payment provider is temporarily unavailable. Please try again.";
  } else if (err.name === "MongoServerSelectionError" || err.name === "MongoNetworkError") {
    status = 503;
    message = "Database is temporarily unavailable. Please try again.";
  }

  if (status >= 500 && status !== 502 && status !== 503) {
    console.error("[server error]", err);
  }

  res.status(status).json({
    success: false,
    message,
    ...(err.code && typeof err.code === "string" ? { code: err.code } : {}),
  });
}
