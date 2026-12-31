import "dotenv/config";
import { ObjectId } from "mongodb";
import { hashPassword } from "better-auth/crypto";
import { connectDB, closeDB, getDB } from "../src/config/db.js";
import { env } from "../src/config/env.js";

const ADMIN_EMAIL = (process.env.SEED_ADMIN_EMAIL || "admin@bechedaw.com").toLowerCase();
const ADMIN_PASSWORD = process.env.SEED_ADMIN_PASSWORD || "Admin@12345";
const SELLER_EMAIL = (process.env.SEED_SELLER_EMAIL || "seller@bechedaw.com").toLowerCase();
const SELLER_PASSWORD = process.env.SEED_SELLER_PASSWORD || "Seller@12345";
const BUYER_EMAIL = (process.env.SEED_BUYER_EMAIL || "buyer@bechedaw.com").toLowerCase();
const BUYER_PASSWORD = process.env.SEED_BUYER_PASSWORD || "Buyer@12345";

const categories = [
  { name: "Electronics", description: "Phones, laptops, audio and gadgets.", slug: "electronics" },
  { name: "Furniture", description: "Home and office furniture.", slug: "furniture" },
  { name: "Vehicles", description: "Bicycles, motorcycles and parts.", slug: "vehicles" },
  { name: "Books", description: "Academic, fiction and programming books.", slug: "books" },
  { name: "Fashion", description: "Clothing, shoes and accessories.", slug: "fashion" },
  { name: "Home Appliances", description: "Kitchen and household appliances.", slug: "home-appliances" },
  { name: "Sports", description: "Sports gear and fitness equipment.", slug: "sports" },
  { name: "Others", description: "Everything else.", slug: "others" },
];

async function ensureAccount({ name, email, password, role = "user", sellerStatus = "none", phone = "" }) {
  const db = getDB();
  const passwordHash = await hashPassword(password);
  const existing = await db.collection("user").findOne({ email });
  const now = new Date();
  const profile = {
    name,
    email,
    emailVerified: true,
    role,
    sellerStatus,
    profileImage: "",
    phone,
    address: "",
    businessName: role === "seller" ? "Bechedaw Verified Store" : "",
    businessDescription: role === "seller" ? "Seeded seller account for local testing." : "",
    isBanned: false,
    updatedAt: now,
  };
  let userId;
  if (existing) {
    userId = existing._id;
    await db.collection("user").updateOne({ _id: userId }, { $set: profile });
  } else {
    const result = await db.collection("user").insertOne({
      ...profile,
      createdAt: now,
    });
    userId = result.insertedId;
  }
  const account = await db.collection("account").findOne({ userId, providerId: "credential" });
  if (account) {
    await db.collection("account").updateOne({ _id: account._id }, { $set: { password: passwordHash, updatedAt: now } });
  } else {
    await db.collection("account").insertOne({
      accountId: userId.toString(),
      providerId: "credential",
      userId,
      password: passwordHash,
      createdAt: now,
      updatedAt: now,
    });
  }
  return userId;
}

async function seed() {
  await connectDB();
  const db = getDB();
  const now = new Date();

  console.log("Seeding categories...");
  for (const category of categories) {
    await db.collection("categories").updateOne(
      { slug: category.slug },
      {
        $set: { ...category, isActive: true, image: "", updatedAt: now },
        $setOnInsert: { createdAt: now },
      },
      { upsert: true },
    );
  }

  console.log("Seeding demo accounts...");
  await ensureAccount({ name: "Bechedaw Admin", email: ADMIN_EMAIL, password: ADMIN_PASSWORD, role: "admin", sellerStatus: "none", phone: "+8801700000001" });
  const sellerId = await ensureAccount({ name: "Rahim Seller", email: SELLER_EMAIL, password: SELLER_PASSWORD, role: "seller", sellerStatus: "approved", phone: "+8801700000002" });
  await ensureAccount({ name: "Karim Buyer", email: BUYER_EMAIL, password: BUYER_PASSWORD, role: "user", sellerStatus: "none", phone: "+8801700000003" });

  const categoryDocs = await db.collection("categories").find({}).toArray();
  const categoryBySlug = new Map(categoryDocs.map((category) => [category.slug, category._id]));

  const sampleListings = [
    {
      title: "Samsung Galaxy A54 5G (Used, 8/256GB)",
      description:
        "Well maintained Samsung Galaxy A54 5G with 8GB RAM and 256GB storage. Comes with original charger and box. Minor scratch on the back, screen is flawless. Battery health is excellent.",
      price: 34500,
      category: "electronics",
      condition: "used",
      location: "Dhanmondi, Dhaka",
      images: ["https://images.unsplash.com/photo-1610945265064-0e34e5519bbf?auto=format&fit=crop&w=900&q=80"],
      status: "active",
      isFeatured: true,
    },
    {
      title: "HP Pavilion 15 Laptop (i5 11th Gen, 16GB RAM)",
      description:
        "HP Pavilion 15 with Intel Core i5 11th generation processor, 16GB RAM and 512GB NVMe SSD. Ideal for students and remote work. Includes laptop bag and charger.",
      price: 62000,
      category: "electronics",
      condition: "like-new",
      location: "Uttara, Dhaka",
      images: ["https://images.unsplash.com/photo-1496181133206-80ce9b88a853?auto=format&fit=crop&w=900&q=80"],
      status: "active",
      isFeatured: true,
    },
    {
      title: "Nordic Oak Study Desk",
      description:
        "Sturdy oak-finish study desk with two drawers. Perfect for a home office or student room. Smooth surface with only light signs of use.",
      price: 8500,
      category: "furniture",
      condition: "used",
      location: "Banani, Dhaka",
      images: ["https://images.unsplash.com/photo-1518455027359-f3f8164ba6bd?auto=format&fit=crop&w=900&q=80"],
      status: "active",
      isFeatured: false,
    },
    {
      title: "Veloce Urban Bicycle (21 Speed)",
      description:
        "Lightweight 21-speed city bicycle with front suspension and disc brakes. Recently serviced with new brake pads. Great for daily commuting.",
      price: 14500,
      category: "vehicles",
      condition: "used",
      location: "Chattogram",
      images: ["https://images.unsplash.com/photo-1485965120184-e220f721d03e?auto=format&fit=crop&w=900&q=80"],
      status: "active",
      isFeatured: true,
    },
    {
      title: "Clean Code & JavaScript Book Bundle",
      description:
        "Bundle of three programming books: Clean Code, Eloquent JavaScript and You Don't Know JS. All paperback, good condition with no missing pages.",
      price: 1650,
      category: "books",
      condition: "used",
      location: "Mirpur, Dhaka",
      images: ["https://images.unsplash.com/photo-1512820790803-83ca734da794?auto=format&fit=crop&w=900&q=80"],
      status: "active",
      isFeatured: false,
    },
    {
      title: "Walton 1.5 Ton Split AC (Inverter)",
      description:
        "Walton inverter split air conditioner, 1.5 ton, cooling works perfectly. Selling because we are shifting abroad. Installation kit included.",
      price: 43000,
      category: "home-appliances",
      condition: "used",
      location: "Bashundhara, Dhaka",
      images: ["https://upload.wikimedia.org/wikipedia/commons/thumb/e/ea/Sanyo_SAP-KRV-93EH.jpg/960px-Sanyo_SAP-KRV-93EH.jpg"],
      status: "pending",
      isFeatured: false,
    },
    {
      title: "Yonex Badminton Racket Set",
      description:
        "Two Yonex badminton rackets with carrying cover and three shuttles. Grip replaced last month, strings are in good tension.",
      price: 3200,
      category: "sports",
      condition: "like-new",
      location: "Sylhet",
      images: ["https://images.unsplash.com/photo-1626224583764-f87db24ac4ea?auto=format&fit=crop&w=900&q=80"],
      status: "pending",
      isFeatured: false,
    },
  ];

  if ((await db.collection("listings").countDocuments({ sellerId })) === 0) {
    console.log("Seeding sample listings...");
    const docs = sampleListings.map((item) => ({
      title: item.title,
      description: item.description,
      images: item.images,
      price: item.price,
      categoryId: categoryBySlug.get(item.category) || new ObjectId(),
      condition: item.condition,
      location: item.location,
      sellerId,
      status: item.status,
      isFeatured: item.isFeatured,
      views: Math.floor(Math.random() * 60) + 5,
      createdAt: new Date(now.getTime() - Math.floor(Math.random() * 20) * 24 * 60 * 60 * 1000),
      updatedAt: now,
    }));
    await db.collection("listings").insertMany(docs);
  }

  console.log("\nSeed complete. Demo logins:");
  console.log(`  Admin  : ${ADMIN_EMAIL} / ${ADMIN_PASSWORD}`);
  console.log(`  Seller : ${SELLER_EMAIL} / ${SELLER_PASSWORD}`);
  console.log(`  Buyer  : ${BUYER_EMAIL} / ${BUYER_PASSWORD}`);
  console.log(`Database : ${env.dbName}`);
  console.log("Change these passwords after your first login in any shared environment.");
}

seed()
  .catch((error) => {
    console.error("Seed failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDB();
  });
