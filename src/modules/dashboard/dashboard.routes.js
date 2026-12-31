import { Router } from "express";
import { getDB } from "../../config/db.js";
import { verifyToken, requireAdmin, requireApprovedSeller } from "../../middleware/auth.js";
import { asyncHandler, serializeOrder, serializeUser, toObjectId } from "../../utils/helpers.js";

const router = Router();
const monthProject = { $dateToString: { format: "%Y-%m", date: "$createdAt" } };

router.get(
  "/admin",
  verifyToken,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const db = getDB();
    const users = db.collection("user");
    const listings = db.collection("listings");
    const orders = db.collection("orders");
    const payments = db.collection("payments");
    const applications = db.collection("sellerApplications");

    const [
      totalUsers,
      totalSellers,
      approvedSellers,
      pendingSellerApplications,
      totalListings,
      totalOrders,
      listingStatus,
      revenueRows,
      monthlyOrders,
      monthlyListings,
      monthlyRevenue,
      popularCategories,
      sellerApprovalTrends,
    ] = await Promise.all([
      users.countDocuments({}),
      users.countDocuments({ role: "seller" }),
      users.countDocuments({ role: "seller", sellerStatus: "approved" }),
      applications.countDocuments({ status: "pending" }),
      listings.countDocuments({ deleted: { $ne: true } }),
      orders.countDocuments({}),
      listings
        .aggregate([
          { $match: { deleted: { $ne: true } } },
          { $group: { _id: "$status", count: { $sum: 1 } } },
          { $project: { _id: 0, status: "$_id", count: 1 } },
          { $sort: { count: -1 } },
        ])
        .toArray(),
      payments
        .aggregate([
          { $match: { status: "paid" } },
          { $group: { _id: null, totalRevenue: { $sum: "$amount" }, paidTransactions: { $sum: 1 } } },
          { $project: { _id: 0, totalRevenue: 1, paidTransactions: 1 } },
        ])
        .toArray(),
      orders
        .aggregate([
          { $group: { _id: monthProject, count: { $sum: 1 }, amount: { $sum: "$amount" } } },
          { $sort: { _id: 1 } },
          { $project: { _id: 0, month: "$_id", count: 1, amount: 1 } },
        ])
        .toArray(),
      listings
        .aggregate([
          { $match: { deleted: { $ne: true } } },
          { $group: { _id: monthProject, count: { $sum: 1 } } },
          { $sort: { _id: 1 } },
          { $project: { _id: 0, month: "$_id", count: 1 } },
        ])
        .toArray(),
      payments
        .aggregate([
          { $match: { status: "paid" } },
          { $group: { _id: monthProject, revenue: { $sum: "$amount" }, count: { $sum: 1 } } },
          { $sort: { _id: 1 } },
          { $project: { _id: 0, month: "$_id", revenue: 1, count: 1 } },
        ])
        .toArray(),
      listings
        .aggregate([
          { $match: { status: "active", deleted: { $ne: true } } },
          { $group: { _id: "$categoryId", count: { $sum: 1 } } },
          { $sort: { count: -1 } },
          { $limit: 8 },
          { $lookup: { from: "categories", localField: "_id", foreignField: "_id", as: "category" } },
          { $unwind: { path: "$category", preserveNullAndEmptyArrays: true } },
          {
            $project: {
              _id: 0,
              categoryId: { $toString: "$_id" },
              name: { $ifNull: ["$category.name", "Uncategorized"] },
              count: 1,
            },
          },
        ])
        .toArray(),
      applications
        .aggregate([
          {
            $group: {
              _id: monthProject,
              approved: { $sum: { $cond: [{ $eq: ["$status", "approved"] }, 1, 0] } },
              rejected: { $sum: { $cond: [{ $eq: ["$status", "rejected"] }, 1, 0] } },
              pending: { $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] } },
            },
          },
          { $sort: { _id: 1 } },
          { $project: { _id: 0, month: "$_id", approved: 1, rejected: 1, pending: 1 } },
        ])
        .toArray(),
    ]);

    const revenue = revenueRows[0] || { totalRevenue: 0, paidTransactions: 0 };
    res.json({
      success: true,
      stats: {
        totalUsers,
        totalSellers,
        approvedSellers,
        pendingSellerApplications,
        totalListings,
        totalOrders,
        totalRevenue: Math.round(revenue.totalRevenue * 100) / 100,
        paidTransactions: revenue.paidTransactions,
      },
      listingStatus,
      monthlyOrders,
      monthlyListings,
      monthlyRevenue,
      popularCategories,
      sellerApprovalTrends,
    });
  }),
);

router.get(
  "/seller",
  verifyToken,
  requireApprovedSeller,
  asyncHandler(async (req, res) => {
    const db = getDB();
    const sellerId = toObjectId(req.user.id);
    const listings = db.collection("listings");
    const orders = db.collection("orders");

    const [statusRows, salesRows, monthlySales, pendingShipments, recentOrders] = await Promise.all([
      listings
        .aggregate([
          { $match: { sellerId, deleted: { $ne: true } } },
          { $group: { _id: "$status", count: { $sum: 1 } } },
          { $project: { _id: 0, status: "$_id", count: 1 } },
        ])
        .toArray(),
      orders
        .aggregate([
          { $match: { sellerId, paymentStatus: "paid", status: { $ne: "refunded" } } },
          { $group: { _id: null, totalSales: { $sum: 1 }, revenue: { $sum: "$amount" } } },
          { $project: { _id: 0, totalSales: 1, revenue: 1 } },
        ])
        .toArray(),
      orders
        .aggregate([
          { $match: { sellerId, paymentStatus: "paid", status: { $ne: "refunded" } } },
          { $group: { _id: monthProject, revenue: { $sum: "$amount" }, count: { $sum: 1 } } },
          { $sort: { _id: 1 } },
          { $project: { _id: 0, month: "$_id", revenue: 1, count: 1 } },
        ])
        .toArray(),
      orders.countDocuments({ sellerId, status: "confirmed", paymentStatus: "paid" }),
      orders.find({ sellerId }).sort({ createdAt: -1 }).limit(5).toArray(),
    ]);

    const counts = Object.fromEntries(statusRows.map((row) => [row.status, row.count]));
    const totalListings = Object.values(counts).reduce((sum, count) => sum + count, 0);
    const sales = salesRows[0] || { totalSales: 0, revenue: 0 };
    res.json({
      success: true,
      stats: {
        totalListings,
        activeListings: counts.active || 0,
        pendingListings: counts.pending || 0,
        soldListings: counts.sold || 0,
        rejectedListings: counts.rejected || 0,
        totalSales: sales.totalSales,
        revenue: Math.round(sales.revenue * 100) / 100,
        pendingShipments,
      },
      monthlySales,
      recentOrders: recentOrders.map(serializeOrder),
    });
  }),
);

router.get(
  "/user",
  verifyToken,
  asyncHandler(async (req, res) => {
    const db = getDB();
    const buyerId = toObjectId(req.user.id);
    const orders = db.collection("orders");
    const [spendRows, orderStatus, recentOrders, recentReviews, user] = await Promise.all([
      orders
        .aggregate([
          { $match: { buyerId, paymentStatus: "paid", status: { $ne: "refunded" } } },
          { $group: { _id: null, totalSpent: { $sum: "$amount" } } },
          { $project: { _id: 0, totalSpent: 1 } },
        ])
        .toArray(),
      orders
        .aggregate([
          { $match: { buyerId } },
          { $group: { _id: "$status", count: { $sum: 1 } } },
          { $project: { _id: 0, status: "$_id", count: 1 } },
        ])
        .toArray(),
      orders.find({ buyerId }).sort({ createdAt: -1 }).limit(5).toArray(),
      db
        .collection("reviews")
        .aggregate([
          { $match: { reviewerId: buyerId } },
          { $sort: { createdAt: -1 } },
          { $limit: 5 },
          {
            $lookup: { from: "orders", localField: "orderId", foreignField: "_id", as: "orderDoc" },
          },
          { $unwind: { path: "$orderDoc", preserveNullAndEmptyArrays: true } },
          {
            $project: {
              _id: 1,
              orderId: 1,
              rating: 1,
              comment: 1,
              createdAt: 1,
              listingTitle: "$orderDoc.listingSnapshot.title",
            },
          },
        ])
        .toArray(),
      db.collection("user").findOne({ _id: buyerId }),
    ]);
    const statusCounts = Object.fromEntries(orderStatus.map((row) => [row.status, row.count]));

    // Use aggregation for the wishlist count as well.
    const wishlistRows = await db
      .collection("user")
      .aggregate([
        { $match: { _id: buyerId } },
        { $project: { count: { $size: { $ifNull: ["$wishlist", []] } } } },
      ])
      .toArray();

    res.json({
      success: true,
      stats: {
        totalOrders: Object.values(statusCounts).reduce((sum, count) => sum + count, 0),
        totalAmountSpent: Math.round((spendRows[0]?.totalSpent || 0) * 100) / 100,
        wishlistCount: wishlistRows[0]?.count || 0,
        orderStatus: orderStatus,
      },
      recentOrders: recentOrders.map(serializeOrder),
      recentReviews: recentReviews.map((review) => ({
        _id: review._id.toString(),
        orderId: review.orderId.toString(),
        rating: review.rating,
        comment: review.comment,
        listingTitle: review.listingTitle || "",
        createdAt: review.createdAt,
      })),
      user: serializeUser(user),
    });
  }),
);

export default router;
