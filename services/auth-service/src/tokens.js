import crypto from "crypto";
import jwt from "jsonwebtoken";
import { config } from "./config.js";
import { prisma } from "./db.js";

// The gateway verifies with the same issuer + algorithm.
export const JWT_ISSUER = "reservex-auth";

export function signAccessToken(user) {
  return jwt.sign({ role: user.role, email: user.email }, config.jwtSecret, {
    algorithm: "HS256",
    issuer: JWT_ISSUER,
    subject: user.id,
    expiresIn: config.accessTtlSeconds,
  });
}

export const generateOpaqueToken = () => crypto.randomBytes(32).toString("base64url");

// Only hashes of refresh / email / reset tokens are stored, so a DB leak does not leak usable tokens.
export const hashToken = (token) => crypto.createHash("sha256").update(token).digest("hex");

export async function issueSession(user) {
  const refreshToken = generateOpaqueToken();
  await prisma.refreshToken.create({
    data: {
      userId: user.id,
      tokenHash: hashToken(refreshToken),
      expiresAt: new Date(Date.now() + config.refreshTtlDays * 24 * 60 * 60 * 1000),
    },
  });

  return {
    accessToken: signAccessToken(user),
    refreshToken,
    tokenType: "Bearer",
    expiresIn: config.accessTtlSeconds,
  };
}
