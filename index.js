import express from 'express';
import cors from 'cors';
import 'dotenv/config';
import { MongoClient } from 'mongodb';

const app = express();
const PORT = process.env.PORT || 5001;

// Middleware
app.use(cors());
app.use(express.json());

// MongoDB URI
const uri = `mongodb+srv://${process.env.DB_USER}:${process.env.DB_PASS}@cluster0.k4uzpdp.mongodb.net/`;
const client = new MongoClient(uri);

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