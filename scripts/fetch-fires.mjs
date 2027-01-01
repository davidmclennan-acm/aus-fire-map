import fs from "node:fs/promises";
import path from "node:path";

const OUTPUT_PATH = path.resolve("data/fires.geojson");
const FETCH_TIMEOUT_MS = 15000;
const HIDE_CONTROLLED_ADVICE_ALL_STATES = false;

const ALERT_META = {
  "Emergency Warning": { rank: 3, color: "#d92b2b", strokeColor: "#991b1b" },
  "Watch and Act": { rank: 2, color: "#e67e22", strokeColor: "#b45309" },
  Advice: { rank: 1, color: "#f1c40f", strokeColor: "#b78103" },
};

async function fetchText(url) {
  const res = await fetch(url, {
    headers: {
      "User-Agent": "AusFireMapAggregator/1.3",
      Accept: "application/geo+json, application/json, application/xml, text/xml, */*",
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

async function fetchJson(url) {
  const text = await fetchText(url);
  return JSON.parse(text);
}

function decodeHtmlEntities(str = "") {
  return String(str)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&amp;/gi, "&")
    .trim();
}

function toTitleCase(str = "") {
  return decodeHtmlEntities(str)
    .toLowerCase()
    .replace(/(^|[\s,/()-])([a-z])/g, (_, sep, ch) => sep + ch.toUpperCase())
    .replace(/\b(Nsw|Act|Vic|Tas|Rfs|Hwy)\b/g, (m) =>
      m.toUpperCase() === "HWY" ? "Hwy" : m.toUpperCase()
    )
    .trim();
}

function normalizeAlertLevel(raw = "") {
  const s = String(raw).toLowerCase();
  if (s.includes("emergency warning") || s === "emergency") return "Emergency Warning";
  if (s.includes("watch and act") || s.includes("watch & act")) return "Watch and Act";
  if (s.includes("advice")) return "Advice";
  return null;
}

function normalizeFireType(raw = "") {
  const s = decodeHtmlEntities(raw).trim();
  if (/bush\s*fire|forest\s*fire/i.test(s)) return "Bushfire";
  if (/grass\s*fire|stubble\s*fire/i.test(s)) return "Grassfire";
  if (/scrub\s*fire|vegetation\s*fire/i.test(s)) return "Scrub fire";
  if (/peat\s*fire/i.test(s)) return "Peat fire";
  if (/structure\s*fire/i.test(s)) return "Structure fire";
  if (/vehicle\s*fire/i.test(s)) return "Vehicle fire";
  if (/hazard\s*reduction|burn\s*off|planned\s*burn|fuel\s*reduction/i.test(s)) {
    return "Planned burn";
  }
  if (/smoke/i.test(s)) return "Smoke alert";
  return "Fire";
}

function normalizeStatus(raw = "", isWarning = false) {
  const s = decodeHtmlEntities(raw).trim();
  if (!s || /^(minor|moderate|severe|extreme|unknown|actual)$/i.test(s)) {
    return isWarning ? "Active warning" : "Active";
  }
  if (/^(out of control|not under control|not yet under control|going)$/i.test(s)) {
    return "Out of control";
  }
  if (/^being controlled$/i.test(s)) return "Being controlled";
  if (/^under control$/i.test(s)) return "Under control";
  if (/^contained$/i.test(s)) return "Contained";
  if (/^(responding|request for assistance)$/i.test(s)) return "Responding";
  if (/^patrolled$/i.test(s)) return "Patrolled";
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function extractHtmlField(htmlDesc = "", key) {
  const regex = new RegExp(`${key}:\\s*([^<\\r\\n]+)`, "i");
  const match = htmlDesc.match(regex);
  return match ? decodeHtmlEntities(match[1]) : "";
}

function zonedPartsToUtcDate(year, monthIndex, day, hour, minute, second, timeZone) {
  const utcGuess = Date.UTC(year, monthIndex, day, hour, minute, second || 0);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(utcGuess));

  const map = {};
  for (const p of parts) map[p.type] = p.value;

  const tzAsUtc = Date.UTC(
    Number(map.year),
    Number(map.month) - 1,
    Number(map.day),
    Number(map.hour) % 24,
    Number(map.minute),
    Number(map.second)
  );
  return new Date(utcGuess - (tzAsUtc - utcGuess));
}

function parseAusDate(raw, timeZone) {
  if (!raw) return null;
  const str = String(raw).trim();

  if (/^\d{4}-\d{2}-\d{2}T.*([+-]\d{2}:?\d{2}|Z)$/i.test(str)) {
    const d = new Date(str);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  const slashMatch = str.match(
    /^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([APap][Mm])?$/
  );
  if (slashMatch) {
    const day = Number(slashMatch[1]);
    const monthIndex = Number(slashMatch[2]) - 1;
    const year = Number(slashMatch[3]);
    let hour = Number(slashMatch[4]);
    const minute = Number(slashMatch[5]);
    const second = slashMatch[6] ? Number(slashMatch[6]) : 0;
    const ampm = (slashMatch[7] || "").toLowerCase();
    if (ampm === "pm" && hour < 12) hour += 12;
    if (ampm === "am" && hour === 12) hour = 0;
    return zonedPartsToUtcDate(year, monthIndex, day, hour, minute, second, timeZone);
  }

  const wordMatch = str.match(
    /^(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([APap][Mm])?$/
  );
  if (wordMatch) {
    const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
    const monthIndex = months[wordMatch[2].toLowerCase()];
    if (monthIndex !== undefined) {
      const day = Number(wordMatch[1]);
      const year = Number(wordMatch[3]);
      let hour = Number(wordMatch[4]);
      const minute = Number(wordMatch[5]);
      const second = wordMatch[6] ? Number(wordMatch[6]) : 0;
      const ampm = (wordMatch[7] || "").toLowerCase();
      if (ampm === "pm" && hour < 12) hour += 12;
      if (ampm === "am" && hour === 12) hour = 0;
      return zonedPartsToUtcDate(year, monthIndex, day, hour, minute, second, timeZone);
    }
  }

  const fallback = new Date(typeof raw === "number" ? raw : str);
  return Number.isNaN(fallback.getTime()) ? null : fallback;
}

function formatAusTime(dateObj, timeZone, fallbackText = "Unavailable") {
  if (!dateObj || Number.isNaN(dateObj.getTime())) return fallbackText;
  return new Intl.DateTimeFormat("en-AU", {
    timeZone,
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(dateObj);
}

function isValidAusCoord(lng, lat) {
  return (
    Number.isFinite(lng) &&
    Number.isFinite(lat) &&
    lng >= 110 &&
    lng <= 169 &&
    lat >= -45 &&
    lat <= -9
  );
}

function sanitizePolygonRings(rings) {
  if (!Array.isArray(rings) || !rings.length) return null;
  // Auto-wrap if an upstream feed supplies a single flat ring [[lng, lat], ...]
  const normalizedRings =
    Array.isArray(rings[0]) && typeof rings[0][0] === "number" ? [rings] : rings;

  const cleanRings = [];
  for (const ring of normalizedRings) {
    if (!Array.isArray(ring)) continue;
    const pts = [];
    for (const pt of ring) {
      if (Array.isArray(pt) && isValidAusCoord(Number(pt[0]), Number(pt[1]))) {
        pts.push([Number(pt[0]), Number(pt[1])]);
      }
    }
    if (pts.length < 3) continue;
    const first = pts[0];
    const last = pts[pts.length - 1];
    if (first[0] !== last[0] || first[1] !== last[1]) {
      pts.push([first[0], first[1]]);
    }
    if (pts.length >= 4) cleanRings.push(pts);
  }
  return cleanRings.length ? cleanRings : null;
}

function getPolygonBounds(areaGeom) {
  let minLng = Infinity, maxLng = -Infinity, minLat = Infinity, maxLat = -Infinity;
  let count = 0;
  const polys = areaGeom.type === "Polygon" ? [areaGeom.coordinates] : areaGeom.coordinates;
  for (const poly of polys) {
    for (const ring of poly) {
      for (const [lng, lat] of ring) {
        if (lng < minLng) minLng = lng;
        if (lng > maxLng) maxLng = lng;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
        count++;
      }
    }
  }
  if (!count) return null;
  return {
    minLng,
    minLat,
    maxLng,
    maxLat,
    center: [(minLng + maxLng) / 2, (minLat + maxLat) / 2],
  };
}

function explodeGeometry(geom) {
  const polygons = [];
  let point = null;

  function walk(g) {
    if (!g || typeof g !== "object") return;
    if (g.type === "Point" && Array.isArray(g.coordinates)) {
      const lng = Number(g.coordinates[0]);
      const lat = Number(g.coordinates[1]);
      if (!point && isValidAusCoord(lng, lat)) {
        point = { type: "Point", coordinates: [lng, lat] };
      }
    } else if (g.type === "Polygon") {
      const clean = sanitizePolygonRings(g.coordinates);
      if (clean) polygons.push(clean);
    } else if (g.type === "MultiPolygon" && Array.isArray(g.coordinates)) {
      for (const polyCoords of g.coordinates) {
        const clean = sanitizePolygonRings(polyCoords);
        if (clean) polygons.push(clean);
      }
    } else if (g.type === "GeometryCollection" && Array.isArray(g.geometries)) {
      for (const child of g.geometries) walk(child);
    }
  }
  walk(geom);

  let areaGeom = null;
  if (polygons.length === 1) {
    areaGeom = { type: "Polygon", coordinates: polygons[0] };
  } else if (polygons.length > 1) {
    areaGeom = { type: "MultiPolygon", coordinates: polygons };
  }

  const bounds = areaGeom ? getPolygonBounds(areaGeom) : null;
  if (!point && bounds) {
    point = { type: "Point", coordinates: bounds.center };
  }

  return { areaGeom, pointGeom: point, bounds };
}

function makeStandardFeatures(baseProps, rawGeom) {
  const { areaGeom, pointGeom, bounds } = explodeGeometry(rawGeom);
  const features = [];
  const boundsProps = bounds
    ? {
        minLng: Number(bounds.minLng.toFixed(5)),
        minLat: Number(bounds.minLat.toFixed(5)),
        maxLng: Number(bounds.maxLng.toFixed(5)),
        maxLat: Number(bounds.maxLat.toFixed(5)),
      }
    : {};

  if (areaGeom) {
    features.push({
      type: "Feature",
      geometry: areaGeom,
      properties: { ...baseProps, ...boundsProps, featureRole: "area", hasPolygon: true },
    });
  }
  if (pointGeom) {
    features.push({
      type: "Feature",
      geometry: pointGeom,
      properties: {
        ...baseProps,
        ...boundsProps,
        featureRole: "point",
        hasPolygon: Boolean(areaGeom),
      },
    });
  }
  return features;
}

// ======================================================
// SHARED CAP-AU XML PARSER (TasALERT & NSW IncidentAlerts)
// ======================================================
function getXmlTag(xml, tag) {
  const re = new RegExp(`<(?:[\\w-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${tag}>`, "i");
  const m = xml.match(re);
  return m ? decodeHtmlEntities(m[1]) : "";
}

function getAllXmlBlocks(xml, tag) {
  const re = new RegExp(`<(?:[\\w-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${tag}>`, "gi");
  return Array.from(xml.matchAll(re), (m) => m[1]);
}

function formatHectares(rawVal) {
  const num = Number(String(rawVal || "").replace(/[^0-9.]/g, ""));
  if (!Number.isFinite(num) || num <= 0) return "Not reported";
  if (num >= 10) return `${Math.round(num).toLocaleString("en-AU")} ha`;
  return `${Number(num.toFixed(1))} ha`;
}

function parseCapAuAlerts(xml, options) {
  const {
    idPrefix,
    defaultState,
    timeZone,
    defaultAgencyName,
    defaultAgencyUrl,
    requirePolygon = false,
  } = options;

  const alertBlocks = getAllXmlBlocks(xml, "alert");
  const cancelledIds = new Set();

  for (const alertXml of alertBlocks) {
    const headerXml = alertXml.split(/<(?:[\w-]+:)?info\b/i)[0] || "";
    if (getXmlTag(headerXml, "msgType").toLowerCase() === "cancel") {
      const refs = getXmlTag(headerXml, "references");
      for (const token of refs.split(/\s+/)) {
        const parts = token.split(",");
        if (parts[1]) cancelledIds.add(parts[1]);
      }
    }
  }

  const out = [];
  for (let i = 0; i < alertBlocks.length; i++) {
    const alertXml = alertBlocks[i];
    const headerXml = alertXml.split(/<(?:[\w-]+:)?info\b/i)[0] || "";

    const capStatus = getXmlTag(headerXml, "status");
    const msgType = getXmlTag(headerXml, "msgType");
    if (capStatus.toLowerCase() !== "actual") continue;
    if (/^(cancel|error)$/i.test(msgType)) continue;

    const identifier = getXmlTag(headerXml, "identifier") || `${idPrefix}-${i}`;
    if (cancelledIds.has(identifier)) continue;

    const sentStr = getXmlTag(headerXml, "sent");
    const infoBlocks = getAllXmlBlocks(alertXml, "info");
    if (!infoBlocks.length) continue;
    const infoXml =
      infoBlocks.find((b) => /^en/i.test(getXmlTag(b, "language"))) || infoBlocks[0];

    const expiresDate = parseAusDate(getXmlTag(infoXml, "expires"), timeZone);
    if (expiresDate && expiresDate.getTime() < Date.now()) continue;

    const params = {};
    for (const pBlock of getAllXmlBlocks(infoXml, "parameter")) {
      const k = getXmlTag(pBlock, "valueName");
      const v = getXmlTag(pBlock, "value");
      if (k) params[k] = v;
    }

    const category = getXmlTag(infoXml, "category");
    const event = getXmlTag(infoXml, "event");
    const incidentType = params.IncidentType || params.Type || event || "Bushfire";
    const isFire =
      /^yes$/i.test(params.IsFire || "") ||
      /^fire$/i.test(category) ||
      /fire/i.test(event) ||
      /fire/i.test(incidentType);
    if (!isFire) continue;
    if (/total fire ban|fire danger rating|planned burn|fuel reduction|hazard reduction/i.test(`${event} ${incidentType}`)) {
      continue;
    }

    const headline = getXmlTag(infoXml, "headline");
    const alertLevel =
      normalizeAlertLevel(params.AlertLevel) ||
      normalizeAlertLevel(params.WarningLevel) ||
      normalizeAlertLevel(headline);
    if (!alertLevel) continue;

    const status = normalizeStatus(params.Status || "Active warning", true);
    if (
      HIDE_CONTROLLED_ADVICE_ALL_STATES &&
      alertLevel === "Advice" &&
      (status === "Under control" || status === "Contained")
    ) {
      continue;
    }

    const areaBlocks = getAllXmlBlocks(infoXml, "area");
    const geomChildren = [];
    const areaDescs = [];
    let hasCapPolygon = false;

    for (const areaXml of areaBlocks) {
      const desc = getXmlTag(areaXml, "areaDesc");
      if (desc) areaDescs.push(desc);

      for (const polyRaw of getAllXmlBlocks(areaXml, "polygon")) {
        const ring = [];
        for (const pair of decodeHtmlEntities(polyRaw).split(/\s+/)) {
          const [latStr, lngStr] = pair.split(",");
          const lat = Number(latStr);
          const lng = Number(lngStr);
          if (isValidAusCoord(lng, lat)) ring.push([lng, lat]);
        }
        if (ring.length >= 3) {
          hasCapPolygon = true;
          geomChildren.push({ type: "Polygon", coordinates: [ring] });
        }
      }

      for (const circleRaw of getAllXmlBlocks(areaXml, "circle")) {
        const [coordPart] = decodeHtmlEntities(circleRaw).split(/\s+/);
        if (coordPart) {
          const [latStr, lngStr] = coordPart.split(",");
          const lat = Number(latStr);
          const lng = Number(lngStr);
          if (isValidAusCoord(lng, lat)) {
            geomChildren.push({ type: "Point", coordinates: [lng, lat] });
          }
        }
      }
    }

    if (!geomChildren.length) continue;
    if (requirePolygon && !hasCapPolygon) continue;

    const rawTitle =
      areaDescs[0] ||
      headline
        .replace(/^.*?(Emergency Warning|Watch and Act|Advice)\s*[-:]\s*/i, "")
        .split(/\s+-\s+/)[0] ||
      `${defaultState} Fire Alert`;

    const effectiveStr = getXmlTag(infoXml, "effective") || sentStr;
    const parsedDate = parseAusDate(effectiveStr, timeZone);
    const updatedText = formatAusTime(parsedDate, timeZone, "Unavailable");

    const rawCouncil = params.CouncilArea || params.Location || "";
    const isAct = defaultState === "NSW" && rawCouncil.trim().toUpperCase() === "ACT";
    const resolvedState = isAct ? "ACT" : defaultState;

    const agency = params.Agency || getXmlTag(infoXml, "senderName") || defaultAgencyName;
    const councilDisplay =
      rawCouncil && !/^not available$/i.test(rawCouncil) ? rawCouncil : agency;

    const rawWeb = getXmlTag(infoXml, "web");
    const webUrl = isAct
      ? "https://esa.act.gov.au/?fullmap=true"
      : /^https?:\/\//i.test(rawWeb)
      ? rawWeb
      : defaultAgencyUrl;
    const meta = ALERT_META[alertLevel];

    const baseProps = {
      id: `${idPrefix}-${identifier}`,
      state: resolvedState,
      title: rawTitle,
      alertLevel,
      alertRank: meta.rank,
      color: meta.color,
      strokeColor: meta.strokeColor,
      fireType: normalizeFireType(incidentType),
      status,
      sizeText: formatHectares(params.Fireground || params.FireSize),
      council: councilDisplay,
      areaKind: "warning",
      updatedIso: parsedDate ? parsedDate.toISOString() : null,
      updatedText,
      agencyName: isAct ? "ACT ESA" : defaultAgencyName,
      agencyUrl: webUrl,
    };

    out.push(
      ...makeStandardFeatures(baseProps, {
        type: "GeometryCollection",
        geometries: geomChildren,
      })
    );
  }
  return out;
}

// ======================================================
// PART 1: NSW & ACT (majorIncidents.json + IncidentAlerts.xml)
// ======================================================
async function fetchNswWarningPolygons() {
  try {
    const url = `https://www.rfs.nsw.gov.au/feeds/IncidentAlerts.xml?t=${Date.now()}`;
    const xml = await fetchText(url);
    if (!xml || !/<(?:[\w-]+:)?alert\b/i.test(xml)) return [];
    return parseCapAuAlerts(xml, {
      idPrefix: "nsw-warn",
      defaultState: "NSW",
      timeZone: "Australia/Sydney",
      defaultAgencyName: "NSW RFS",
      defaultAgencyUrl: "https://www.rfs.nsw.gov.au/fire-information/fires-near-me",
      requirePolygon: true,
    });
  } catch (err) {
    console.warn("[nsw-warn] optional IncidentAlerts.xml skipped:", err.message);
    return [];
  }
}

async function fetchNswAct() {
  const url = `https://www.rfs.nsw.gov.au/feeds/majorIncidents.json?t=${Date.now()}`;
  const [data, warningFeatures] = await Promise.all([
    fetchJson(url),
    fetchNswWarningPolygons(),
  ]);
  if (!Array.isArray(data.features)) throw new Error("NSW RFS invalid GeoJSON");

  const out = [...warningFeatures];
  for (let i = 0; i < data.features.length; i++) {
    const f = data.features[i];
    const p = f.properties || {};
    const rawCat = String(p.category || "").trim();
    if (!rawCat || rawCat === "Not Applicable" || rawCat === "Under Control") continue;

    const alertLevel = normalizeAlertLevel(rawCat);
    if (!alertLevel) continue;

    const desc = p.description || "";
    const rawStatus = extractHtmlField(desc, "STATUS") || "Active";
    if (/^(safe|complete|closed|out)$/i.test(rawStatus)) continue;

    const rawType = extractHtmlField(desc, "TYPE") || "Bushfire";
    if (/hazard reduction|burn off|planned burn/i.test(rawType) && alertLevel === "Advice") {
      continue;
    }

    const status = normalizeStatus(rawStatus, false);
    if (HIDE_CONTROLLED_ADVICE_ALL_STATES && alertLevel === "Advice" && status === "Under control") {
      continue;
    }

    const fireType = normalizeFireType(rawType);
    const sizeText = extractHtmlField(desc, "SIZE") || "Not reported";
    const council = extractHtmlField(desc, "COUNCIL AREA") || "";
    const rawUpdated = extractHtmlField(desc, "UPDATED") || p.pubDate || "";

    const isAct = council.toUpperCase() === "ACT";
    const tz = "Australia/Sydney";
    const parsedDate = parseAusDate(rawUpdated, tz) || parseAusDate(p.pubDate, tz);
    const updatedText = formatAusTime(parsedDate, tz, rawUpdated || "Unavailable");

    const cleanTitle = toTitleCase(
      String(p.title || "Unnamed Incident").replace(
        /^(Bush Fire|Grass Fire|Scrub Fire|Forest Fire|Structure Fire|Vehicle Fire|Burn off|Hazard Reduction)\s*-\s*/i,
        ""
      )
    );
    const id = String(p.guid || p.id || `${cleanTitle}-${i}`).split("/").pop();
    const meta = ALERT_META[alertLevel];

    const baseProps = {
      id: `${isAct ? "act" : "nsw"}-${id}`,
      state: isAct ? "ACT" : "NSW",
      title: cleanTitle,
      alertLevel,
      alertRank: meta.rank,
      color: meta.color,
      strokeColor: meta.strokeColor,
      fireType,
      status,
      sizeText,
      council: council || (isAct ? "ACT" : "NSW"),
      areaKind: "fireground",
      updatedIso: parsedDate ? parsedDate.toISOString() : null,
      updatedText,
      agencyName: isAct ? "ACT ESA" : "NSW RFS",
      agencyUrl: isAct
        ? "https://esa.act.gov.au/?fullmap=true"
        : "https://www.rfs.nsw.gov.au/fire-information/fires-near-me",
    };

    out.push(...makeStandardFeatures(baseProps, f.geometry));
  }
  return out;
}

// ======================================================
// PART 2: VICTORIA (VicEmergency OSOM GeoJSON)
// ======================================================
async function fetchVic() {
  const url = `https://emergency.vic.gov.au/public/osom-geojson.json?t=${Date.now()}`;
  const data = await fetchJson(url);
  if (!Array.isArray(data.features)) throw new Error("VicEmergency invalid GeoJSON");

  const incidentById = new Map();
  for (const f of data.features) {
    const p = f.properties || {};
    if (String(p.feedType || "").toLowerCase() === "incident") {
      const keys = [p.id, p.incidentNo, p.sourceId, f.id].filter(Boolean).map(String);
      for (const k of keys) incidentById.set(k, f);
    }
  }

  const out = [];
  for (let i = 0; i < data.features.length; i++) {
    const f = data.features[i];
    const p = f.properties || {};

    // Skip cross-border NSW RFS items mirrored in Victoria's feed
    if (/nsw\/rfs/i.test(String(p.sourceOrg || ""))) continue;

    const feedType = String(p.feedType || "").toLowerCase();
    const cat1 = String(p.category1 || "");
    const cat2 = String(p.category2 || "");
    const capEvent = String(p.cap?.event || "");
    const rawStatus = decodeHtmlEntities(p.status || "");

    if (feedType === "burn-area") continue;

    const combinedCat = `${cat1} ${cat2} ${capEvent} ${p.eventCode || ""}`;
    if (!/fire/i.test(combinedCat)) continue;
    if (/total fire ban|fire danger rating|planned burn|burn off|fuel reduction|structure fire|non structure/i.test(combinedCat)) {
      continue;
    }
    if (/^(false alarm|safe|complete|closed)$/i.test(rawStatus)) continue;

    const isWarning = feedType === "warning";
    let alertLevel =
      normalizeAlertLevel(cat1) ||
      normalizeAlertLevel(cat2) ||
      normalizeAlertLevel(p.warningLevel) ||
      normalizeAlertLevel(capEvent) ||
      (isWarning ? normalizeAlertLevel(p.webHeadline) : null);

    // Active, uncontained Victorian vegetation fires (feedType: "incident") carry category1="Fire"
    // rather than an AWS tier; include active bush/grass/scrub fires at Advice to match NSW RFS.
    if (!alertLevel && feedType === "incident") {
      const isVegetationFire =
        /bush\s*fire|grass\s*fire|scrub\s*fire|forest\s*fire/i.test(cat2) ||
        (/^fire$/i.test(cat1) && /^VIC\/(CFA|DEECA|DELWP)$/i.test(String(p.sourceOrg || "")) && !/other|alarm/i.test(cat2));
      const isFinishedOrControlled = /^(under control|contained|safe|complete|closed)$/i.test(rawStatus);
      if (isVegetationFire && !isFinishedOrControlled) {
        alertLevel = "Advice";
      }
    }

    if (!alertLevel) continue;

    const linkedKeys = [
      p.sourceId,
      p.incidentNo,
      ...(Array.isArray(p.incidentList) ? p.incidentList.map((x) => x?.id || x) : []),
    ]
      .filter(Boolean)
      .map(String);
    const linkedIncident = linkedKeys.map((k) => incidentById.get(k)).find(Boolean);
    const incProps = linkedIncident?.properties || {};

    const chosenRawStatus =
      /^(minor|moderate|severe|extreme|unknown|actual)$/i.test(rawStatus) && incProps.status
        ? incProps.status
        : rawStatus;
    const status = normalizeStatus(chosenRawStatus, isWarning);

    if (
      HIDE_CONTROLLED_ADVICE_ALL_STATES &&
      alertLevel === "Advice" &&
      (status === "Under control" || status === "Contained")
    ) {
      continue;
    }

    const meta = ALERT_META[alertLevel];
    const rawLoc = p.location || incProps.location || p.name || "Unnamed Incident";
    const cleanTitle = toTitleCase(
      String(rawLoc).replace(/^(Fire|Bushfire|Grassfire|Scrub Fire)\s*-\s*/i, "")
    );

    const tz = "Australia/Melbourne";
    const parsedDate = parseAusDate(p.updated || p.created || incProps.updated, tz);
    const updatedText = formatAusTime(parsedDate, tz, "Unavailable");

    const rawId = p.capId || p.id || f.id || p.incidentNo || `${cleanTitle}-${i}`;
    const cleanId = String(rawId).split(":").pop();
    const agencyUrl =
      typeof p.url === "string" && /^https?:\/\//i.test(p.url)
        ? p.url
        : "https://emergency.vic.gov.au/respond/";

    const specificType =
      !cat2 || /^fire$/i.test(cat2)
        ? incProps.category2 || capEvent || cat2 || "Fire"
        : cat2;

    const baseProps = {
      id: `vic-${feedType || "item"}-${cleanId}`,
      state: "VIC",
      title: cleanTitle,
      alertLevel,
      alertRank: meta.rank,
      color: meta.color,
      strokeColor: meta.strokeColor,
      fireType: normalizeFireType(specificType),
      status,
      sizeText: decodeHtmlEntities(p.sizeFmt || incProps.sizeFmt || "Not reported"),
      council: toTitleCase(p.municipality || incProps.municipality || "Victoria"),
      areaKind: isWarning ? "warning" : "fireground",
      updatedIso: parsedDate ? parsedDate.toISOString() : null,
      updatedText,
      agencyName: "VicEmergency",
      agencyUrl,
    };

    out.push(...makeStandardFeatures(baseProps, f.geometry));
  }
  return out;
}

// ======================================================
// PART 3: TASMANIA (TasALERT CAP-AU XML)
// ======================================================
async function fetchTas() {
  const url = `https://alert.tas.gov.au/data/cap-au.xml?t=${Date.now()}`;
  const xml = await fetchText(url);
  if (!/<(?:[\w-]+:)?alert\b/i.test(xml) && !/\?xml/i.test(xml)) {
    throw new Error("TasALERT invalid CAP-AU XML");
  }
  return parseCapAuAlerts(xml, {
    idPrefix: "tas",
    defaultState: "TAS",
    timeZone: "Australia/Hobart",
    defaultAgencyName: "TasALERT",
    defaultAgencyUrl: "https://alert.tas.gov.au/",
    requirePolygon: false,
  });
}

// ======================================================
// PART 4: MERGE WITH PER-STATE FAILSAFE FALLBACK
// ======================================================
async function loadPreviousGeojson() {
  if (process.env.PREVIOUS_GEOJSON_URL) {
    try {
      return await fetchJson(`${process.env.PREVIOUS_GEOJSON_URL}?t=${Date.now()}`);
    } catch (err) {
      console.warn("Remote previous GeoJSON not loaded:", err.message);
    }
  }
  try {
    const raw = await fs.readFile(OUTPUT_PATH, "utf8");
    return JSON.parse(raw);
  } catch {
    return { type: "FeatureCollection", metadata: { sources: {} }, features: [] };
  }
}

async function runSource(key, states, fetcher, prev, sourcesStatus, nowIso) {
  try {
    const features = await fetcher();
    sourcesStatus[key] = { ok: true, updatedAt: nowIso, count: features.length };
    console.log(`[${key}] fetched ${features.length} features`);
    return features;
  } catch (err) {
    console.error(`[${key}] failed, retaining previous snapshot:`, err.message);
    const fallback = (prev.features || []).filter((f) =>
      states.includes(f.properties?.state)
    );
    sourcesStatus[key] = {
      ok: false,
      updatedAt: sourcesStatus[key]?.updatedAt || null,
      error: err.message,
      count: fallback.length,
    };
    return fallback;
  }
}

async function main() {
  const prev = await loadPreviousGeojson();
  const nowIso = new Date().toISOString();
  const sourcesStatus = { ...(prev.metadata?.sources || {}) };

  const [nswAct, vic, tas] = await Promise.all([
    runSource("nswAct", ["NSW", "ACT"], fetchNswAct, prev, sourcesStatus, nowIso),
    runSource("vic", ["VIC"], fetchVic, prev, sourcesStatus, nowIso),
    runSource("tas", ["TAS"], fetchTas, prev, sourcesStatus, nowIso),
  ]);

  const allFeatures = [...nswAct, ...vic, ...tas].sort(
    (a, b) => (a.properties.alertRank || 1) - (b.properties.alertRank || 1)
  );

  const output = {
    type: "FeatureCollection",
    metadata: {
      generatedAt: nowIso,
      sources: sourcesStatus,
    },
    features: allFeatures,
  };

  await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
  await fs.writeFile(OUTPUT_PATH, JSON.stringify(output), "utf8");
  console.log(`Wrote ${allFeatures.length} total features to ${OUTPUT_PATH}`);
}

main();
