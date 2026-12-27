// Event pictures: up to MAX_IMAGES per event, stored in Cloudinary, one row each in EventImage. Position 1 is the cover.
//
// Upload order matters for consistency: validate -> upload to Cloudinary -> insert the row in a transaction that
// locks the event. If the row cannot be inserted (limit reached by a parallel upload, event cancelled meanwhile)
// the file is deleted again, so a failed request does not leave anything behind that the event refers to.
import { prisma } from "./db.js";
import { HttpError } from "./http.js";
import { deleteImage, newPublicId, requireCloudinary, uploadImage } from "./cloudinary.js";
import { getOwnedEvent, lockEvent } from "./eventService.js";
import { invalidateEventCache } from "./cache.js";

export const MAX_IMAGES = 6;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const TX_OPTIONS = { timeout: 15_000, maxWait: 5_000 };

// Looks at the bytes, not at what the client claims: JPEG, PNG and WebP only.
export function sniffImage(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return null;
}

const assertEditable = (event) => {
  if (event.status === "CANCELLED") throw new HttpError(409, "Cancelled events cannot be edited");
};

// Cheap checks that run before the request body is read (see the route), and again inside addEventImage.
export async function assertCanAddImage(organizerId, eventId) {
  requireCloudinary();
  const event = await getOwnedEvent(organizerId, eventId);
  assertEditable(event);
  const count = await prisma.eventImage.count({ where: { eventId } });
  if (count >= MAX_IMAGES) throw new HttpError(409, `An event can have at most ${MAX_IMAGES} images`, { maxImages: MAX_IMAGES });
}

export async function addEventImage(organizerId, eventId, bytes) {
  await assertCanAddImage(organizerId, eventId);

  const contentType = sniffImage(bytes);
  if (!contentType) throw new HttpError(415, "The file is not a JPEG, PNG or WebP image");

  const uploaded = await uploadImage({ bytes, contentType, publicId: newPublicId(eventId) });
  try {
    const image = await prisma.$transaction(async (tx) => {
      const event = await lockEvent(tx, eventId, organizerId);
      assertEditable(event);
      const [{ n, next }] = await tx.$queryRaw`
        SELECT COUNT(*)::int AS n, (COALESCE(MAX(position), 0) + 1)::int AS next FROM "EventImage" WHERE "eventId" = ${eventId}`;
      if (n >= MAX_IMAGES) throw new HttpError(409, `An event can have at most ${MAX_IMAGES} images`, { maxImages: MAX_IMAGES });
      return tx.eventImage.create({ data: { eventId, ...uploaded, position: next } });
    }, TX_OPTIONS);
    await invalidateEventCache();
    return image;
  } catch (err) {
    await deleteImage(uploaded.publicId);
    throw err;
  }
}

export async function removeEventImage(organizerId, eventId, imageId) {
  const removed = await prisma.$transaction(async (tx) => {
    assertEditable(await lockEvent(tx, eventId, organizerId));
    const image = await tx.eventImage.findFirst({ where: { id: imageId, eventId } });
    if (!image) throw new HttpError(404, "Image not found");
    await tx.eventImage.deleteMany({ where: { id: imageId } });
    // close the gap so positions stay 1..n and the next image is the cover
    await tx.$executeRaw`
      UPDATE "EventImage" SET position = r.rn::int
      FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY position, "createdAt") AS rn FROM "EventImage" WHERE "eventId" = ${eventId}) r
      WHERE "EventImage".id = r.id`;
    return image;
  }, TX_OPTIONS);

  await invalidateEventCache();
  await deleteImage(removed.publicId); // best effort, see cloudinary.js
}

// imageIds must list every image of the event exactly once; the first one becomes the cover.
export async function reorderEventImages(organizerId, eventId, imageIds) {
  await prisma.$transaction(async (tx) => {
    assertEditable(await lockEvent(tx, eventId, organizerId));
    const current = await tx.eventImage.findMany({ where: { eventId } });
    const same = imageIds.length === current.length && new Set(imageIds).size === imageIds.length && imageIds.every((id) => current.some((c) => c.id === id));
    if (!same) throw new HttpError(400, "imageIds must list every image of the event exactly once");
    for (const [i, id] of imageIds.entries()) await tx.eventImage.update({ where: { id }, data: { position: i + 1 } });
  }, TX_OPTIONS);
  await invalidateEventCache();
}

export async function imagesByEvent(eventIds) {
  const map = new Map(eventIds.map((id) => [id, []]));
  if (eventIds.length === 0) return map;
  const rows = await prisma.eventImage.findMany({ where: { eventId: { in: eventIds } }, orderBy: [{ eventId: "asc" }, { position: "asc" }] });
  for (const r of rows) map.get(r.eventId).push(r);
  return map;
}
