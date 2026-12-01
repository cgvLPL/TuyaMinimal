// Current weather for app-automation weather conditions (2.93.42), from Open-Meteo
// (free, no key — the same source the weather route and home geocoding use).
// currentWeather throws on failure; the caller decides what a missing reading means.

async function getJson(url) {
  let res;
  try { res = await fetch(url, { signal: AbortSignal.timeout(6000) }); }
  catch (e) { throw new Error('Weather service unreachable.'); }
  if (!res.ok) throw new Error('Weather service error (' + res.status + ').');
  return res.json();
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// WMO weather codes → the sky words the editor uses.
function skyFromCode(code) {
  const c = Number(code);
  if (c === 0 || c === 1) return 'sunny';
  if ([2, 3, 45, 48].includes(c)) return 'cloudy';
  if ([71, 73, 75, 77, 85, 86].includes(c)) return 'snowy';
  if ([51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82, 95, 96, 99].includes(c)) return 'rainy';
  return null;
}

function humidityBand(pct) {
  if (pct == null) return null;
  const n = Number(pct);
  if (!Number.isFinite(n)) return null;
  if (n < 40) return 'dry';
  if (n > 70) return 'humid';
  return 'comfortable';
}

// → { temp, humidityPct, humidityBand, sky, windSpeed, pm25, aqi }
// pm25/aqi are null unless needAir. aqi is US AQI — the scale the condition bands
// and the "polluted" threshold use, and the one the weather route shows — falling
// back to European AQI if US AQI is absent.
async function currentWeather(lat, lon, needAir) {
  const qs = 'latitude=' + Number(lat).toFixed(4) + '&longitude=' + Number(lon).toFixed(4);
  const j = await getJson('https://api.open-meteo.com/v1/forecast?' + qs +
    '&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m');
  const cur = (j && j.current) || {};
  const out = {
    temp: num(cur.temperature_2m),
    humidityPct: num(cur.relative_humidity_2m),
    humidityBand: humidityBand(cur.relative_humidity_2m),
    sky: skyFromCode(cur.weather_code),
    windSpeed: num(cur.wind_speed_10m),
    pm25: null,
    aqi: null
  };
  if (needAir) {
    const a = await getJson('https://air-quality-api.open-meteo.com/v1/air-quality?' + qs +
      '&current=pm2_5,us_aqi,european_aqi');
    const ac = (a && a.current) || {};
    out.pm25 = num(ac.pm2_5);
    out.aqi = num(ac.us_aqi) != null ? num(ac.us_aqi) : num(ac.european_aqi);
  }
  return out;
}

module.exports = { currentWeather, skyFromCode, humidityBand };
