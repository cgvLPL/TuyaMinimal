// Sunrise/sunset calculation (NOAA "Almanac for Computers" algorithm), used by the
// app-automation engine for sunrise/sunset conditions and day/night preconditions.
// Accuracy is about a minute at temperate latitudes, which matches the engine's
// one-minute cadence.
const RAD = Math.PI / 180;
const ZENITH = 90.833; // official sunrise/sunset zenith (includes refraction + solar disc)

function norm360(x) { return ((x % 360) + 360) % 360; }
function norm24(x) { return ((x % 24) + 24) % 24; }

// The sunrise (isRise) or sunset instant for the UTC calendar date `ymd` ('YYYYMMDD'),
// as epoch ms. The instant's local date may differ from `ymd` — callers that need a
// specific local date should try neighbouring dates and pick the matching instant.
// Returns null during polar day/night (no event).
function sunEventUTC(lat, lon, ymd, isRise) {
  const y = +ymd.slice(0, 4), m = +ymd.slice(4, 6), d = +ymd.slice(6, 8);
  const N = Math.floor((Date.UTC(y, m - 1, d) - Date.UTC(y, 0, 0)) / 86400000);
  const lngHour = lon / 15;
  const t = N + (((isRise ? 6 : 18) - lngHour) / 24);
  const M = 0.9856 * t - 3.289; // sun's mean anomaly (degrees)
  const L = norm360(M + 1.916 * Math.sin(M * RAD) + 0.020 * Math.sin(2 * M * RAD) + 282.634); // true longitude
  let RA = norm360(Math.atan(0.91764 * Math.tan(L * RAD)) / RAD); // right ascension (degrees)
  RA += Math.floor(L / 90) * 90 - Math.floor(RA / 90) * 90; // same quadrant as L
  RA /= 15; // hours
  const sinDec = 0.39782 * Math.sin(L * RAD);
  const cosDec = Math.cos(Math.asin(sinDec));
  const cosH = (Math.cos(ZENITH * RAD) - sinDec * Math.sin(lat * RAD)) / (cosDec * Math.cos(lat * RAD));
  if (cosH > 1 || cosH < -1) return null; // sun never rises/sets on this date here
  let H = Math.acos(cosH) / RAD; // hour angle (degrees)
  if (isRise) H = 360 - H;
  H /= 15; // hours
  const T = H + RA - 0.06571 * t - 6.622; // local mean time of the event
  const UT = norm24(T - lngHour);
  return Date.UTC(y, m - 1, d) + UT * 3600000;
}

module.exports = { sunEventUTC };
