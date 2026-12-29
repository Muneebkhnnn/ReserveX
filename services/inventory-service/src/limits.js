const positive = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

// Keeps ticket generation (one row per ticket) and the capacity maths in a sane range.
export const MAX_TICKETS_PER_EVENT = positive(process.env.MAX_TICKETS_PER_EVENT, 10000);
export const MAX_PER_CUSTOMER_LIMIT = 20;

// Gross floor space per person in m², i.e. including the aisles / gaps between people.
// These are rough planning assumptions, not safety standards: configure them for your venues
// and always check the venue's permitted occupancy with the local authority.
export const SPACE_PER_PERSON_M2 = {
  STANDING: positive(process.env.CAPACITY_M2_PER_PERSON_STANDING, 0.5),
  SEATED: positive(process.env.CAPACITY_M2_PER_PERSON_SEATED, 1.0),
  MIXED: positive(process.env.CAPACITY_M2_PER_PERSON_MIXED, 0.75),
};

// Organizers may override the assumption, but not go denser than this.
export const MIN_SPACE_PER_PERSON_M2 = {
  STANDING: positive(process.env.CAPACITY_MIN_M2_PER_PERSON_STANDING, 0.4),
  SEATED: positive(process.env.CAPACITY_MIN_M2_PER_PERSON_SEATED, 0.6),
  MIXED: positive(process.env.CAPACITY_MIN_M2_PER_PERSON_MIXED, 0.46),
};
