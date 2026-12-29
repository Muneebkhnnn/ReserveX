// The database column for the title is `name`; the API calls it `title`.

// Cloudinary delivery urls take transformations right after /upload/: cropped, resized, best format and quality.
const transform = (url, t) => url.replace("/upload/", `/upload/${t}/`);
export const imageDto = (i) => ({
  id: i.id,
  url: i.url,
  cardUrl: transform(i.url, "c_fill,w_800,h_450,q_auto,f_auto"),
  thumbUrl: transform(i.url, "c_fill,w_200,h_200,q_auto,f_auto"),
  width: i.width,
  height: i.height,
  position: i.position,
});
const imageFields = (images) => ({ coverImage: images[0] ? imageDto(images[0]) : null, images: images.map(imageDto) });

export const hostEventDto = (e, counts, warnings = [], images = []) => ({
  id: e.id,
  title: e.name,
  description: e.description,
  category: e.category,
  status: e.status,
  startsAt: e.startsAt,
  endsAt: e.endsAt,
  venue: { name: e.venueName, address: e.venueAddress, city: e.city },
  price: e.price,
  totalTickets: e.totalTickets,
  maxPerCustomer: e.maxPerCustomer,
  capacityPlanning: {
    venueAreaM2: e.venueAreaM2,
    venueArrangement: e.venueArrangement,
    verifiedMaxOccupancy: e.verifiedMaxOccupancy,
  },
  ...imageFields(images),
  tickets: counts, // { total, available, reserved, sold }
  warnings,
  publishedAt: e.publishedAt,
  cancelledAt: e.cancelledAt,
  createdAt: e.createdAt,
  updatedAt: e.updatedAt,
});

// What anyone can see: no organizer id, no sold / reserved numbers, only what is still available.
export const publicEventDto = (e, available, images = []) => {
  const salesOpen = e.status === "PUBLISHED" && e.startsAt > new Date() && available > 0;
  return {
    id: e.id,
    title: e.name,
    description: e.description,
    category: e.category,
    status: e.status,
    startsAt: e.startsAt,
    endsAt: e.endsAt,
    venue: { name: e.venueName, address: e.venueAddress, city: e.city },
    price: e.price,
    maxPerCustomer: e.maxPerCustomer,
    ...imageFields(images),
    available,
    soldOut: e.status !== "DRAFT" && available === 0,
    salesOpen,
  };
};
