import { z } from "zod";

export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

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

export const idParam = z.string().uuid();
