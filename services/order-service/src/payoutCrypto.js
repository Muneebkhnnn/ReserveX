// Payout details (bank account, UPI ID, PayPal email) are stored with AES-256-GCM and only ever shown masked,
// except to the admin who has to send the money. The organizer id is bound into the ciphertext (AAD), so a
// row copied onto another organizer does not decrypt.
import crypto from "crypto";

const MIN_KEY_LENGTH = 32;

// Read lazily: dotenv may load after this module is imported. Changing the key makes stored details unreadable.
function key() {
  const secret = process.env.PAYOUT_ENCRYPTION_KEY;
  if (!secret || secret.length < MIN_KEY_LENGTH) return null;
  return crypto.createHash("sha256").update(secret).digest();
}

export const isConfigured = () => key() !== null;

export function encryptDetails(organizerId, details) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  cipher.setAAD(Buffer.from(organizerId));
  const data = Buffer.concat([cipher.update(JSON.stringify(details), "utf8"), cipher.final()]);
  return ["v1", iv, cipher.getAuthTag(), data].map((p) => (Buffer.isBuffer(p) ? p.toString("base64") : p)).join(":");
}

export function decryptDetails(organizerId, stored) {
  const [, iv, tag, data] = stored.split(":").map((p, i) => (i === 0 ? p : Buffer.from(p, "base64")));
  const decipher = crypto.createDecipheriv("aes-256-gcm", key(), iv, { authTagLength: 16 });
  decipher.setAAD(Buffer.from(organizerId));
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8"));
}

// What may be shown back: the last few characters only.
export function maskDetails(details) {
  if (details.type === "BANK") return `••••${details.accountNumber.slice(-4)}`;
  const [name, domain] = (details.upiId ?? details.email).split("@");
  return `••••${name.length > 2 ? name.slice(-2) : ""}@${domain}`;
}
