import { z } from "zod";

export const emailSchema = z.string().trim().toLowerCase().email().max(254);
// bcrypt only uses the first 72 bytes, so longer passwords would be silently truncated.
export const newPasswordSchema = z
  .string()
  .min(8, "Password must be at least 8 characters")
  .max(72, "Password must be at most 72 characters");

// Returns parsed data, or sends a 400 and returns null.
export function parseOr400(schema, data, res) {
  const result = schema.safeParse(data ?? {});
  if (!result.success) {
    res.status(400).json({
      error: "Validation failed",
      details: result.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })),
    });
    return null;
  }
  return result.data;
}

// Express 4 does not catch rejected promises from async handlers.
export const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

export function publicUser(user) {
  return {
    id: user.id,
    email: user.email,
    role: user.role,
    emailVerified: user.emailVerified,
    organizerStatus: user.organizerStatus,
    organizerName: user.organizerName,
  };
}
