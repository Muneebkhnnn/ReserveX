import { MAX_TICKETS_PER_EVENT, MIN_SPACE_PER_PERSON_M2, SPACE_PER_PERSON_M2 } from "./limits.js";

export const ADVISORY_NOTE =
  "This is an advisory estimate from floor area only. Subtract stages, walkways, equipment, bars, " +
  "entrances and emergency routes from the area yourself, and never exceed the venue's permitted " +
  "occupancy or local fire-safety requirements.";

// area / space-per-person, then capped by the occupancy limit the organizer declares and by the
// platform's per-event ticket limit. ReserveX cannot verify a declared occupancy; it only enforces it.
export function estimateCapacity({ areaM2, arrangement, spacePerPersonM2, declaredMaxOccupancy }) {
  const defaultSpace = SPACE_PER_PERSON_M2[arrangement];
  const minSpace = MIN_SPACE_PER_PERSON_M2[arrangement];
  const space = spacePerPersonM2 ?? defaultSpace;

  if (space < minSpace) {
    return { error: `spacePerPersonM2 cannot be below ${minSpace} m² for ${arrangement.toLowerCase()} events` };
  }

  const areaEstimate = Math.floor(areaM2 / space);

  const candidates = [{ limit: areaEstimate, limitedBy: "area" }];
  if (declaredMaxOccupancy) candidates.push({ limit: declaredMaxOccupancy, limitedBy: "declared_occupancy" });
  candidates.push({ limit: MAX_TICKETS_PER_EVENT, limitedBy: "platform_limit" });
  const binding = candidates.reduce((a, b) => (b.limit < a.limit ? b : a));

  const warnings = [ADVISORY_NOTE];
  if (space < defaultSpace) {
    warnings.push(
      `${space} m² per person is denser than the default of ${defaultSpace} m² for ${arrangement.toLowerCase()} events.`
    );
  }
  if (!declaredMaxOccupancy) {
    warnings.push("No venue occupancy limit declared. Enter it (declaredMaxOccupancy) so it can cap your ticket total.");
  }

  return {
    estimate: {
      areaM2,
      arrangement,
      spacePerPersonM2: space,
      defaultSpacePerPersonM2: defaultSpace,
      areaEstimate,
      declaredMaxOccupancy: declaredMaxOccupancy ?? null,
      recommendedMaxTickets: binding.limit,
      limitedBy: binding.limitedBy,
      warnings,
    },
  };
}
