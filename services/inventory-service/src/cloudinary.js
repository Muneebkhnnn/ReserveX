// Minimal Cloudinary client (signed REST calls, no SDK): upload an image, delete an image.
//
// Config (all three are needed, otherwise uploads answer 503 and the rest of the service is unaffected):
//   CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET
// Optional: CLOUDINARY_FOLDER (default reservex/events), CLOUDINARY_API_BASE (tests point it at a fake).
//
// Signing: sha1 of the request parameters (sorted by name, "name=value" joined with "&", without file, api_key,
// cloud_name and resource_type) followed by the API secret. The secret never leaves this service.
import crypto from "crypto";
import { HttpError } from "./http.js";

const cfg = () => ({
  cloud: process.env.CLOUDINARY_CLOUD_NAME,
  key: process.env.CLOUDINARY_API_KEY,
  secret: process.env.CLOUDINARY_API_SECRET,
  base: process.env.CLOUDINARY_API_BASE || "https://api.cloudinary.com",
  folder: (process.env.CLOUDINARY_FOLDER || "reservex/events").replace(/^\/+|\/+$/g, ""),
});

export const cloudinaryConfigured = () => {
  const { cloud, key, secret } = cfg();
  return Boolean(cloud && key && secret);
};

export const sign = (params, secret) =>
  crypto
    .createHash("sha1")
    .update(
      Object.keys(params)
        .filter((k) => params[k] !== undefined && params[k] !== "")
        .sort()
        .map((k) => `${k}=${params[k]}`)
        .join("&") + secret
    )
    .digest("hex");

export const newPublicId = (eventId) => `${cfg().folder}/${eventId}/${crypto.randomUUID()}`;

export function requireCloudinary() {
  if (!cloudinaryConfigured()) throw new HttpError(503, "Image uploads are not configured on this server");
}

async function post(path, params, { file, timeoutMs } = {}) {
  const { cloud, key, secret, base } = cfg();
  const timestamp = Math.floor(Date.now() / 1000);
  const signed = { ...params, timestamp };

  const form = new FormData();
  for (const [k, v] of Object.entries(signed)) form.append(k, String(v));
  form.append("api_key", key);
  form.append("signature", sign(signed, secret));
  if (file) form.append("file", new Blob([file.bytes], { type: file.contentType }), "upload");

  const res = await fetch(`${base}/v1_1/${cloud}/image/${path}`, { method: "POST", body: form, signal: AbortSignal.timeout(timeoutMs) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`Cloudinary ${path} failed (${res.status}): ${body?.error?.message ?? "no details"}`);
    err.status = res.status;
    throw err;
  }
  return body;
}

// Throws a 502 HttpError when Cloudinary cannot take the file; the details stay in the log.
export async function uploadImage({ bytes, contentType, publicId }) {
  try {
    const r = await post("upload", { allowed_formats: "jpg,png,webp", public_id: publicId }, { file: { bytes, contentType }, timeoutMs: 20_000 });
    return { publicId: r.public_id, url: r.secure_url, width: r.width, height: r.height, bytes: r.bytes, format: r.format };
  } catch (err) {
    console.error("cloudinary upload failed:", err.message);
    throw new HttpError(502, "The image could not be stored. Please try again.");
  }
}

// Best effort: a file that cannot be deleted right now is only an orphan in storage, never a broken event, so
// failures are logged (with the public id, for a later clean-up) instead of failing the request.
export async function deleteImage(publicId) {
  try {
    await post("destroy", { public_id: publicId, invalidate: true }, { timeoutMs: 8_000 });
  } catch (err) {
    console.warn(`cloudinary delete failed for ${publicId}: ${err.message}`);
  }
}
