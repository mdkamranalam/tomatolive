const EARTH_RADIUS_KM = 6371;
const AVG_CITY_SPEED_KM_PER_HOUR = 25;
const PICKUP_BUFFER_SECONDS = 120;
const UNASSIGNED_BUFFER_SECONDS = 300;
const MIN_ACTIVE_ETA_SECONDS = 60;

export interface LatLng {
  lat: number;
  lng: number;
}

export function haversineKm(a: LatLng, b: LatLng): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const sinHalfLat = Math.sin(dLat / 2);
  const sinHalfLng = Math.sin(dLng / 2);
  const h =
    sinHalfLat * sinHalfLat +
    Math.cos(lat1) * Math.cos(lat2) * sinHalfLng * sinHalfLng;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

function kmToSeconds(km: number): number {
  return (km / AVG_CITY_SPEED_KM_PER_HOUR) * 3600;
}

export function computeEtaSeconds(params: {
  status: string;
  rider: LatLng | null;
  restaurant: LatLng;
  dropoff: LatLng;
}): number {
  const { status, rider, restaurant, dropoff } = params;

  if (status === "DELIVERED" || status === "CANCELLED") {
    return 0;
  }

  let totalSeconds: number;
  if (!rider) {
    // No rider assigned/known yet: restaurant->dropoff + assignment buffer
    totalSeconds = kmToSeconds(haversineKm(restaurant, dropoff)) + UNASSIGNED_BUFFER_SECONDS;
  } else if (status === "PICKED_UP") {
    totalSeconds = kmToSeconds(haversineKm(rider, dropoff));
  } else {
    // Rider heading to restaurant, then to customer
    const toRestaurant = kmToSeconds(haversineKm(rider, restaurant));
    const toDropoff = kmToSeconds(haversineKm(restaurant, dropoff));
    totalSeconds = toRestaurant + PICKUP_BUFFER_SECONDS + toDropoff;
  }

  return Math.max(MIN_ACTIVE_ETA_SECONDS, Math.round(totalSeconds));
}
