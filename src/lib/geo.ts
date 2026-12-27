export const CITY_CENTERS: Record<string, { lat: number; lng: number; defaultAddress: string }> = {
  bengaluru: { lat: 12.96801, lng: 77.5871, defaultAddress: 'MG Road, Bengaluru' },
  bangalore: { lat: 12.96801, lng: 77.5871, defaultAddress: 'MG Road, Bengaluru' },
  mumbai: { lat: 19.05897, lng: 72.87822, defaultAddress: 'Bandra West, Mumbai' },
  delhi: { lat: 28.62248, lng: 77.21457, defaultAddress: 'Connaught Place, Delhi' },
  hyderabad: { lat: 17.38923, lng: 78.48036, defaultAddress: 'Banjara Hills, Hyderabad' },
  pune: { lat: 18.51159, lng: 73.87447, defaultAddress: 'Koregaon Park, Pune' },
  chennai: { lat: 13.06893, lng: 80.27467, defaultAddress: 'T. Nagar, Chennai' },
};

export function normalizeCityName(city: string): string {
  const clean = city.trim().toLowerCase();
  if (clean === 'bangalore') return 'Bengaluru';
  const match = Object.keys(CITY_CENTERS).find((k) => k === clean);
  if (!match) return city.trim();
  return match.charAt(0).toUpperCase() + match.slice(1);
}

export function getCityCenter(city: string): { lat: number; lng: number; defaultAddress: string } {
  const key = city.trim().toLowerCase();
  return CITY_CENTERS[key] ?? CITY_CENTERS.bengaluru;
}

/**
 * Great-circle (Haversine) distance in kilometers between two lat/lng coordinates.
 */
export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371; // Earth radius in km
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c * 100) / 100;
}

/**
 * Delivery ETA = prep_minutes + travel time based on distance.
 * Assumes ~2.5 min/km city delivery speed + 4 min pickup/handoff buffer.
 */
export function estimateEtaMinutes(prepMinutes: number, distanceKm: number): number {
  const travelMinutes = Math.round(distanceKm * 2.5 + 4);
  return Math.max(10, Math.round(prepMinutes + travelMinutes));
}
