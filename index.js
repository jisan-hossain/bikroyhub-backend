import express from 'express';
import cors from 'cors';
import 'dotenv/config';
import { MongoClient } from 'mongodb';

const app = express();
const PORT = Number(process.env.PORT) || 5001;
const CLIENT_URL = process.env.CLIENT_URL || "http://localhost:3000";
const MONGODB_URI = process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/bikroyhub";

// Middleware
app.use(cors({ origin: CLIENT_URL, credentials: true }));
app.use(express.json());

// MongoDB connection
const client = new MongoClient(MONGODB_URI);

async function run() {
  try {
    // Database-এর সাথে কানেক্ট করা
    await client.connect();
    console.log("MongoDB connected successfully!");

    // আপনার ডেটাবেস ও কালেকশন (নাম পছন্দমতো বদলে নিতে পারেন)
    const db = client.db("bikroyhub");
    const productsCollection = db.collection("products");

    // উদাহরণ API: সব প্রোডাক্ট দেখার জন্য
    app.get('/products', async (req, res) => {
      const result = await productsCollection.find().toArray();
      res.send(result);
    });

  } catch (error) {
    console.error("MongoDB connection error:", error);
  }
}

run();

// Root route
app.get('/', (req, res) => {
  res.send('BikroyHub Server is running!');
});

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});