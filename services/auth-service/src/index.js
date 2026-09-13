import express from "express";
import dotenv from "dotenv";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { PrismaClient } from "@prisma/client";

dotenv.config();
const app = express();
app.use(express.json());
const prisma = new PrismaClient();

// Same internal-secret pattern as inventory-service's /sell and /release —

// the internal secret protects service-to-service endpoints from being invoked by untrusted clients."

const INTERNAL_SECRET = process.env.INTERNAL_SERVICE_SECRET;

function requireInternalSecret(req, res, next) {
  const provided = req.headers["x-internal-secret"];
  if (!INTERNAL_SECRET || provided !== INTERNAL_SECRET) {
    return res.status(403).json({ error: "Forbidden" });
  }
  next();
}

app.post("/register", async (req, res) => {
  const { email, password } = req.body;
  try {
    const passwordHash = await bcrypt.hash(password, 10);
    const user = await prisma.user.create({ data: { email, passwordHash } });
    res.status(201).json({ id: user.id, email: user.email });
  } catch (err) {
    if (err.code === "P2002") return res.status(409).json({ error: "Email already registered" });
    console.error(err);
    res.status(500).json({ error: "Internal error" });
  }
});

app.post("/login", async (req, res) => {
  const { email, password } = req.body;

  const user = await prisma.user.findUnique({ where: { email } });

  if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
    return res.status(401).json({ error: "Invalid credentials" });
  }

  res.json({
    success: true,
    user: {
      id: user.id,
      email: user.email,
    },
  });
});

// Used by order-service to resolve a recipient email for the post-payment
// confirmation email 
app.get("/users/:id", requireInternalSecret, async (req, res) => {
  const { id } = req.params;
  try {
    const user = await prisma.user.findUnique({ where: { id }, select: { id: true, email: true } });
    if (!user) return res.status(404).json({ error: "User not found" });
    res.json({ user });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal error" });
  }
});

const PORT = process.env.PORT || 4001;
app.listen(PORT, () => console.log(`auth-service listening on ${PORT}`));
