import { describe, expect, it } from "vitest";
import { computeEtaSeconds, haversineKm } from "../src/modules/tracking/eta.js";

describe("Haversine & ETA calculation", () => {
  it("computes ~0 km for identical coordinates", () => {
    const p = { lat: 12.9716, lng: 77.5946 };
    expect(haversineKm(p, p)).toBeCloseTo(0, 5);
  });

  it("returns 0 ETA for terminal orders", () => {
    const base = {
      rider: { lat: 12.97, lng: 77.59 },
      restaurant: { lat: 12.975, lng: 77.595 },
      dropoff: { lat: 12.98, lng: 77.6 },
    };
    expect(computeEtaSeconds({ ...base, status: "DELIVERED" })).toBe(0);
    expect(computeEtaSeconds({ ...base, status: "CANCELLED" })).toBe(0);
  });

  it("gives a shorter ETA after pickup than before pickup for the same positions", () => {
    const base = {
      rider: { lat: 12.96, lng: 77.58 },
      restaurant: { lat: 12.97, lng: 77.59 },
      dropoff: { lat: 12.98, lng: 77.6 },
    };
    const beforePickup = computeEtaSeconds({ ...base, status: "READY" });
    const afterPickup = computeEtaSeconds({ ...base, status: "PICKED_UP" });
    expect(beforePickup).toBeGreaterThan(afterPickup);
    expect(afterPickup).toBeGreaterThanOrEqual(60);
  });
});
