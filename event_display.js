let map;
let markers = [];
let allEventsData = [];
let isGeocoding = false;
let eventsData = null;

let venuesLookup = {};
let performersLookup = {};
let toursLookup = {};

let mapViewPinned = false;
let pinnedMapView = null;

// ---------------------------------------------------------------------------
// Lazy Leaflet/map loading — event_guide.html no longer links/preloads
// Leaflet's CSS or JS. The events list (which is what the page is for, and
// what search engines need) is built without it; the map is an enhancement
// that arrives afterwards. Until then:
//   - event.coords are still computed (addMarkerForEvent()), so the list and
//     "fit map to events" logic have what they need;
//   - the list is simply shown unfiltered — once the map exists its viewport
//     filters the list as before (updateMapView()).
// Same approach as venues.js / tour_display.js / event.js / festival_display.js.
// ---------------------------------------------------------------------------
let leafletPromise = null;
let mapInitPromise = null;

const LEAFLET_JS_URL =
  "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.js";
const LEAFLET_CSS_URL =
  "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.css";

function loadLeaflet() {
  if (window.L) return Promise.resolve(window.L);
  if (leafletPromise) return leafletPromise;

  leafletPromise = new Promise((resolve, reject) => {
    const stylesheet = document.createElement("link");
    stylesheet.rel = "stylesheet";
    stylesheet.href = LEAFLET_CSS_URL;
    document.head.appendChild(stylesheet);

    const script = document.createElement("script");
    script.src = LEAFLET_JS_URL;
    script.async = true;
    script.onload = () => resolve(window.L);
    script.onerror = () => reject(new Error("Leaflet could not be loaded"));
    document.head.appendChild(script);
  });

  return leafletPromise;
}

/**
 * Creates the Leaflet map the first time it's needed (loading Leaflet
 * itself first), then catches it up with whatever has already been
 * displayed: draws markers for every event already in allEventsData and
 * fits/pins the view, exactly as displayEvents() would have if the map had
 * been ready. Safe to call more than once. Resolves to null (and hides the
 * map panel) if Leaflet can't be loaded — the list still works without it.
 * @returns {Promise<L.Map|null>}
 */
function ensureMapInitialized() {
  if (map) return Promise.resolve(map);
  if (mapInitPromise) return mapInitPromise;

  mapInitPromise = loadLeaflet()
    .then(() => {
      map = initMap("map", updateMapView);
      addResetMapControl();
      map.invalidateSize();
      redrawAllMarkers();
      fitMapToEvents();
      return map;
    })
    .catch((error) => {
      console.error("Failed to load events map:", error);
      const mapContainer = document.getElementById("map-container");
      if (mapContainer) mapContainer.style.display = "none";
      return null;
    });

  return mapInitPromise;
}

/**
 * Draws a marker for every already-displayed event that has coordinates —
 * used once, when the map first becomes available after events were
 * processed without it.
 */
function redrawAllMarkers() {
  if (!map) return;
  markers = clearMarkers(map, markers);
  allEventsData.forEach((eventData) => {
    if (eventData.coords) createMarkerForEvent(eventData);
  });

  // Apply the current type/search/cancelled/etc. filters to the new
  // markers. Nothing about the filter checkboxes has changed, so don't let
  // this call re-save them as the visitor's remembered preferences (it
  // would clobber their own settings after opening a shared link).
  const previous = suppressFilterPrefsSave;
  suppressFilterPrefsSave = true;
  try {
    filterEvents();
  } finally {
    suppressFilterPrefsSave = previous;
  }
}

// True only while checkboxes are being set programmatically from a
// shared/bookmarked URL's own filter params. A link someone shares
// deliberately encodes a specific view — it shouldn't silently overwrite
// the visitor's own remembered filter preferences below just because it
// happened to be opened once. See writeStoredFilterPrefs()/filterEvents().
let suppressFilterPrefsSave = false;

// UK_IRELAND_BOUNDS — defined in shared_utils.js

const EVENT_TYPES = {
  SESSION: "session",
  FOLK: "folk",
  MUSIC: "music",
  POETRY: "poetry",
  SPECIAL: "special",
  STORYCLUB: "storyclub",
  FESTIVAL: "festival",
  // Value MUST be exactly "storywalk" — it has to match
  // eventTypeFilterClass("isStoryWalk") (flag.replace(/^is/,"").toLowerCase())
  // so the CSS class addEventTypeClasses() adds and the class filterEvents()
  // later looks for when reconstructing flags from a rendered card agree.
  STORY_WALK: "storywalk",
};

// ---------------------------------------------------------------------------
// Event type registry — single source of truth for how type flags like
// isMusic/isPoetry/isFolk map to tour processing, ticketed-event fields,
// one-off event arrays, and filter checkboxes. To add a new type-flag
// (e.g. isComedy), add one entry to the relevant table below; the
// processing/filtering/search/shareable-URL/checkbox-sync logic all read
// from these tables instead of hardcoding each flag individually.
// ---------------------------------------------------------------------------

// Types a *tour* can be flagged as via a top-level tour.isX boolean, in
// priority order (first true flag wins if more than one is somehow set).
// Used by processTourEvents() and searchAllUpcoming() so a new tour-level
// type flag only needs to be added here.
const TOUR_TYPE_FLAGS = [
  { flag: "isMusic", type: EVENT_TYPES.MUSIC },
  { flag: "isPoetry", type: EVENT_TYPES.POETRY },
  { flag: "isSpecial", type: EVENT_TYPES.SPECIAL },
];

function getTourEventType(tour) {
  const match = TOUR_TYPE_FLAGS.find(({ flag }) => tour && tour[flag]);
  return match ? match.type : null;
}

// Event types that carry the "ticketed one-off" extra fields (tour_id,
// performer, description, flyers, ticket_url, etc.) in createEventData(),
// and get the club-badge + tickets section on the event card.
const TICKETED_EVENT_TYPES = new Set([
  EVENT_TYPES.SPECIAL,
  EVENT_TYPES.MUSIC,
  EVENT_TYPES.POETRY,
]);

function isTicketedEvent(eventData) {
  return TICKETED_EVENT_TYPES.has(getEventType(eventData));
}

// One-off event arrays in eventsData that are processed identically to
// specificEvents (flat list, .date/.datetimes, no schedule/exceptions).
// Add a tuple here (plus the matching array in your data + schema) to
// support a new one-off event category — processSpecialEvents() and the
// searchAllUpcoming() flat-event search loop both read this table.
const FLAT_EVENT_SOURCES = [
  { dataKey: "specificEvents", type: EVENT_TYPES.SPECIAL },
  { dataKey: "musicEvents", type: EVENT_TYPES.MUSIC },
  { dataKey: "poetryEvents", type: EVENT_TYPES.POETRY },
];

// Simple type-toggle filter checkboxes (excludes storyclubsOn/specialOn,
// which have bespoke show-logic in shouldShowEvent()). Each entry drives:
// the checkbox element id, the eventData boolean flag it reads, the CSS
// class used on .event elements (assumed to be the flag name minus its
// "is" prefix, lowercased — e.g. isMusic -> "music"), the shareable-URL
// param name, its default checked state, and whether a completely-empty
// URL (noneSelected) should fall back to "on" for it (matches the prior
// folk/sessions behaviour; music/poetry intentionally stay off).
const EVENT_TYPE_FILTERS = [
  {
    id: "showMusic",
    flag: "isMusic",
    param: "music",
    default: false,
    noneSelectedFallback: false,
  },
  {
    id: "showPoetry",
    flag: "isPoetry",
    param: "poetry",
    default: false,
    noneSelectedFallback: false,
  },
  {
    id: "showFolk",
    flag: "isFolk",
    param: "folk",
    default: false,
    noneSelectedFallback: true,
  },
  {
    id: "showSessions",
    flag: "isSession",
    param: "sessions",
    default: false,
    noneSelectedFallback: true,
  },
  {
    // Off by default with no bare-URL fallback (matches music/poetry, not
    // folk/sessions) — a story walk should only appear when explicitly
    // requested, not for a first-time visitor or an existing shared link.
    // See shouldShowEvent()'s isStoryWalk guard above for why this entry
    // alone (not the Special/Storyclub checkboxes) governs a walk's
    // visibility despite a walk also carrying isSpecial/isStoryclub.
    id: "showStoryWalks",
    flag: "isStoryWalk",
    param: "walks",
    default: false,
    noneSelectedFallback: false,
  },
];

function eventTypeFilterClass(flag) {
  return flag.replace(/^is/, "").toLowerCase();
}

// ---------------------------------------------------------------------
// Persisted filter preferences (localStorage)
// ---------------------------------------------------------------------
// Remembers which category/display checkboxes a visitor last chose, so
// they don't start from scratch every visit. This is deliberately
// localStorage, not a cookie: it never leaves the browser, which keeps
// it consistent with this site's "no cookies or tracking" footer note.
//
// Precedence on load (see the init IIFE below):
//   1. URL filter params, if present — a shared/bookmarked link always
//      wins, and does NOT get saved over the visitor's own preferences.
//   2. Stored preferences from a previous visit.
//   3. The hardcoded defaults below (first-ever visit, or storage
//      blocked/unavailable).
const FILTER_PREFS_STORAGE_KEY = "ntEventFilterPrefs";

// One entry per checkbox we remember. Reuses each EVENT_TYPE_FILTERS
// entry's own `default`, so adding/changing a category there doesn't
// require a second edit here.
const PERSISTABLE_FILTER_DEFAULTS = {
  storyclubsOn: true,
  specialOn: true,
  hideCancelled: true,
  hidePastEvents: false,
  hideSoldOutEvents: false,
  ...Object.fromEntries(
    EVENT_TYPE_FILTERS.map(({ id, default: fallback }) => [id, fallback]),
  ),
};

function readStoredFilterPrefs() {
  try {
    const raw = localStorage.getItem(FILTER_PREFS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (err) {
    // Storage disabled/unavailable (private browsing, locked-down
    // browser settings, corrupted value, etc.) — treat as "nothing
    // stored" rather than breaking the page.
    return null;
  }
}

// Saves the checkboxes' current state. Called from filterEvents(), i.e.
// on every user-driven change — except while suppressFilterPrefsSave is
// set (applying a shared link's own params during page load).
function writeStoredFilterPrefs() {
  const prefs = {};
  Object.keys(PERSISTABLE_FILTER_DEFAULTS).forEach((id) => {
    const el = document.getElementById(id);
    if (el) prefs[id] = el.checked;
  });
  try {
    localStorage.setItem(FILTER_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch (err) {
    // No usable storage — the page still works, the choice just won't
    // carry over to next time.
  }
}

// Applies stored preferences (falling back to the hardcoded default for
// any checkbox missing from what was stored — e.g. a category added
// since the visitor's last visit) to the checkboxes. Only called when
// there are no URL filter params to apply instead.
function applyStoredOrDefaultFilterPrefs() {
  const stored = readStoredFilterPrefs() || {};
  Object.entries(PERSISTABLE_FILTER_DEFAULTS).forEach(([id, fallback]) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.checked = typeof stored[id] === "boolean" ? stored[id] : fallback;
  });
}

// DAYS_OF_WEEK, MONTHS_SHORT, DAY_MAP, OCCURRENCE_MAP — defined once in
// shared_utils.js (loaded before this file), since event_display.js,
// storyclub.js, and venues.js all used identical copies.

/**
 * Parse a single "DD/MM/YYYY : H.MMpm" datetime string into { date, time }.
 * Returns null if the string is malformed.
 * @param {string} str
 * @returns {{ date: Date, time: string }|null}
 */
function parseDatetimeString(str) {
  if (!str) return null;
  const sep = str.indexOf(" : ");
  if (sep === -1) return null;
  const datePart = str.slice(0, sep).trim();
  const timePart = str.slice(sep + 3).trim();
  const date = parseDateString(datePart);
  if (!date) return null;
  return { date, time: timePart };
}

/**
 * Expand an event's `datetimes` array into an array of { event, date, time }
 * objects, one per entry.  Each returned object is a shallow clone of the
 * base event with `date` and `time` overridden so it can be handed straight
 * to createEventData() / buildEventSearchText().
 *
 * If the event has no `datetimes` array (or it is empty), falls back to the
 * `date` field, which may be:
 *   - a single DD/MM/YYYY string  → one entry
 *   - an array of DD/MM/YYYY strings → one entry per date (same event, multiple dates)
 *
 * Callers can always iterate the result without special-casing.
 *
 * @param {object} event - Raw event record from the JSON.
 * @returns {{ flatEvent: object, date: Date }[]}
 */
function expandDatetimes(event) {
  if (Array.isArray(event.datetimes) && event.datetimes.length > 0) {
    const results = [];
    for (const dtStr of event.datetimes) {
      const parsed = parseDatetimeString(dtStr);
      if (!parsed) {
        console.warn(
          `Could not parse datetime string: "${dtStr}" in event: ${event.name}`,
        );
        continue;
      }
      // Shallow clone with date/time overridden
      results.push({
        flatEvent: { ...event, date: undefined, time: parsed.time },
        date: parsed.date,
      });
    }
    return results;
  }

  // Fallback: date field may be a single string or an array of strings.
  // Normalise to an array so we can handle both cases uniformly.
  const dateField = event.date;
  const dateStrings = Array.isArray(dateField) ? dateField : [dateField];

  const results = [];
  for (const dateStr of dateStrings) {
    const date = parseDateString(dateStr);
    if (!date) {
      if (dateStr) {
        console.warn(
          `Could not parse date string: "${dateStr}" in event: ${event.name}`,
        );
      }
      continue;
    }
    // When there are multiple dates, give each clone a plain string date
    // so downstream code (createEventData etc.) sees the same shape as
    // a normal single-date event.
    results.push({
      flatEvent: Array.isArray(dateField) ? { ...event, date: dateStr } : event,
      date,
    });
  }
  return results;
}

// escapeHtml() — defined in shared_utils.js

// sanitizeUrl() — defined in shared_utils.js

// loadEventsData() — defined in shared_utils.js

function extractPostcodeArea(location) {
  if (!location) return "";
  const parts = location.split(",");
  const lastPart = parts[parts.length - 1].trim();
  const postcodeMatch = lastPart.match(/^([A-Z]+)/i);
  return postcodeMatch ? postcodeMatch[1] : "";
}

// initMap() — defined in shared_utils.js

// findNthDayInMonth() and parseSchedule() used to be a full independent
// recurrence-expansion implementation (~250 lines), duplicated — with a
// crash bug on structured "weekly"/"monthly" schedule objects, and no
// recognition of "first wednesday" as an alias for "1st wednesday" — from
// storyclub.js's version. Both now live once in recurrence-engine.js
// (loaded before this file). parseSchedule() here is kept only as a
// same-signature wrapper so the many existing call sites (feature-slot
// matching, upcoming-club highlights, etc.) don't need to change; it
// returns raw recurring dates with NO exception handling, exactly as
// before — exceptions are applied in processRecurringEvents() below via
// the richer RecurrenceEngine.scheduledOccurrencesInRange().
function parseSchedule(schedule, startDate, endDate) {
  return RecurrenceEngine.expandRawSchedule(schedule, startDate, endDate);
}

function getMonthParity(date) {
  return (date.getMonth() + 1) % 2 === 0 ? "even" : "odd";
}

function getEventDescription(event) {
  // First priority: event-specific description
  if (event.description && event.description.trim()) {
    return event.description;
  }

  // Second priority: tour description via tour_id lookup
  if (event.tour_id && toursLookup[event.tour_id]?.tour_description) {
    return toursLookup[event.tour_id].tour_description;
  }

  return "";
}

function resolveEventVenue(event, date) {
  const parity = getMonthParity(date);

  let venue_id = event.venue_id || null;
  let location = null;
  let latlon = null;
  let venue_url = null;

  // Check alternate locations first
  if (event.alternate_locations?.[parity]) {
    venue_id = event.alternate_locations[parity].venue_id || venue_id;
  }

  // Look up venue details from venues collection
  if (venue_id && venuesLookup[venue_id]) {
    const venue = venuesLookup[venue_id];
    location = venue.full_address || venue.name;
    latlon = venue.latlon || null;
    venue_url = venue.url || null;
  }

  return { location, latlon, venue_url, venue_id };
}

// parseExceptionDate() used to live here; exception parsing (including its
// 2-digit-year leniency) now lives in recurrence-engine.js's
// scheduledOccurrencesInRange(), called from processRecurringEvents().

function createSafePopup(eventData) {
  const container = document.createElement("div");
  container.className = "popup-content";

  const h3 = document.createElement("h3");
  h3.textContent = eventData.name;
  container.appendChild(h3);

  const dateP = document.createElement("p");
  const dateStrong = document.createElement("strong");
  dateStrong.textContent = formatDate(eventData.date);
  dateP.appendChild(dateStrong);
  container.appendChild(dateP);

  const locationP = document.createElement("p");
  locationP.textContent = eventData.location;
  container.appendChild(locationP);

  if (eventData.performer) {
    const performerP = document.createElement("p");
    const performerEm = document.createElement("em");
    performerEm.textContent = eventData.performer;
    performerP.appendChild(performerEm);
    container.appendChild(performerP);
  }

  return container;
}

// A filename in a recurring club's `club_flyers[]` list that starts with
// YYYY_MM_DD (e.g. "2026_03_15_special_guest.jpg") is treated as a flyer
// for that specific date's occurrence, rather than generic club artwork.
// parseDatedClubFlyer() (shared_utils.js) is the single implementation of
// the YYYY_MM_DD detection, shared with the flyers/storyclub/venues pages.
function findDatedClubFlyers(flyers, date) {
  if (!Array.isArray(flyers) || !date) return [];
  return flyers
    .filter((f) => typeof f === "string" && f.trim())
    .map((f) => f.trim())
    .filter((f) => {
      const flyerDate = parseDatedClubFlyer(f);
      return flyerDate && flyerDate.toDateString() === date.toDateString();
    });
}

function createEventData(baseEvent, date, eventType) {
  const { location, latlon, venue_url, venue_id } = resolveEventVenue(
    baseEvent,
    date,
  );

  const eventData = {
    name: baseEvent.name,
    date: date,
    time: baseEvent.time || null,
    location: location,
    latlon: latlon,
    venue_url: venue_url,
    venue_id: venue_id,
    price: baseEvent.price || null,
    isStoryclub: eventType === "storyclub",
    isSpecial: eventType === "special",
    isMusic: eventType === "music",
    isPoetry: eventType === "poetry",
    isFolk: eventType === "folk",
    isSession: eventType === "session",
    isRepertoireShow: !!baseEvent.isRepertoireShow,
    isStoryWalk: !!baseEvent.isStoryWalk,
    isCancelled: !!baseEvent.isCancelled,
    isSoldOut: !!baseEvent.isSoldOut,
    video_trailer: baseEvent.video_trailer || null,
  };

  // Add type-specific fields
  if (
    eventType === "storyclub" ||
    eventType === "folk" ||
    eventType === "session"
  ) {
    eventData.club = baseEvent.club;
    eventData.facebook = baseEvent.facebook || null;
    eventData.email = baseEvent.email || null;
    eventData.link = baseEvent.link || null;
    eventData.schedule = baseEvent.schedule || null;
    eventData.alternate_locations = baseEvent.alternate_locations || null;
    eventData.exceptions = baseEvent.exceptions || null;
    eventData.club_flyer = baseEvent.club_flyer || null;
    eventData.club_dated_flyers = findDatedClubFlyers(
      getClubFlyers(baseEvent), // club_flyers + legacy `flyers`
      date,
    );
    eventData.feature_slots = baseEvent.feature_slots || null;

    if (eventType === "folk") {
      eventData.storiesWelcome = baseEvent.storiesWelcome || false;
      eventData.byInvitation = baseEvent.byInvitation || null;
    }
  }

  if (TICKETED_EVENT_TYPES.has(eventType)) {
    eventData.tour_id = baseEvent.tour_id || null;
    eventData.club = baseEvent.club || null;

    // Collect all performer IDs: singular + array, deduplicated, preserving order
    const allPerformerIds = [];
    if (baseEvent.performer_id) allPerformerIds.push(baseEvent.performer_id);
    if (Array.isArray(baseEvent.performer_ids)) {
      baseEvent.performer_ids.forEach((id) => {
        if (!allPerformerIds.includes(id)) allPerformerIds.push(id);
      });
    }

    if (allPerformerIds.length > 0) {
      const names = allPerformerIds
        .map((id) => performersLookup[id]?.name)
        .filter(Boolean);
      eventData.performer = names.length
        ? names.join(", ")
        : baseEvent.performer || null;
      // performer_url only meaningful for a single performer; resolve config → troupe
      eventData.performer_url =
        allPerformerIds.length === 1
          ? resolvePerformerDisplay(allPerformerIds[0], performersLookup).record
              ?.url || null
          : null;
    } else {
      eventData.performer = baseEvent.performer || null;
      eventData.performer_url = null;
    }

    // Keep both fields: singular for tour-merge key compat, array for profile links
    eventData.performer_id = baseEvent.performer_id || null;
    eventData.performer_ids = allPerformerIds;

    eventData.description = baseEvent.description || null;
    // getEventLevelFlyers() merges event_flyer/event_flyer2/event_flyers
    // (see shared_utils.js) — works the same whether baseEvent is a raw
    // specificEvent/musicEvent/poetryEvent or an already-merged tour/show
    // date from buildTourMergedEvent()/buildShowMergedEvent() below, since
    // both pass those same field names through.
    const eventFlyers = getEventLevelFlyers(baseEvent);
    eventData.event_flyer = eventFlyers[0]?.filename || null;
    eventData.event_flyers = eventFlyers;
    // tour_flyers is fully resolved (and may have more than one entry) by
    // buildTourMergedEvent(), which has the actual tour record to call
    // getTourLevelFlyers() on; a raw musicEvent/poetryEvent's rare direct
    // tour_flyer field (this function has no tour record to resolve
    // further here) just becomes a single-entry list, so callers can
    // always read tour_flyers either way.
    eventData.tour_flyer = baseEvent.tour_flyer || null;
    eventData.tour_flyers = Array.isArray(baseEvent.tour_flyers)
      ? baseEvent.tour_flyers
      : baseEvent.tour_flyer
        ? [{ filename: baseEvent.tour_flyer, label: "Tour flyer" }]
        : [];
    eventData.fb_event = baseEvent.fb_event || null;
    eventData.ticket_url = baseEvent.ticket_url || null;
    eventData.wider_event = baseEvent.wider_event || null;
    // "link" is the schema field name for storyclub/folk/session events;
    // "event_url" is the equivalent field name used on tourDate records.
    // Accept either here so a specificEvent/musicEvent/poetryEvent can use
    // whichever reads more naturally — both render as the same website icon.
    eventData.link = baseEvent.link || baseEvent.event_url || null;
  }

  return eventData;
}

// ---------------------------------------------------------------------------
// Merged-event builders
// These extract the object-construction logic that was previously duplicated
// between the process* functions and searchAllUpcoming.
// ---------------------------------------------------------------------------

/**
 * Build the merged event object for a single tour date.
 * Used by both processTourEvents() and searchAllUpcoming().
 *
 * Note: the tour's own name/performer/video_trailer/tour_description may
 * themselves already be inherited from a linked repertoire_shows entry —
 * see applyRepertoireInheritance() in shared_utils.js, which resolves that
 * once at load time so tour.* here can just be read directly. The only
 * repertoire-related thing still handled here is description_prefix,
 * which is per-date so can't be resolved that early.
 *
 * @param {object} tour     - The tour record from toursLookup.
 * @param {string} tourKey  - The tour's key (used as tour_id).
 * @param {object} tourDate - One entry from tour.tour_dates[].
 * @returns {object}
 */
function buildTourMergedEvent(tour, tourKey, tourDate) {
  const tourFlyers = getTourLevelFlyers(tour);
  return {
    name: tour.name,
    tour_id: tourKey,
    performer_id: tour.performer_id || null,
    performer_ids: Array.isArray(tour.performer_ids) ? tour.performer_ids : [],
    date: tourDate.date,
    time: tourDate.time || tour.time || null,
    price: tourDate.price || tour.price || null,
    venue_id: tourDate.venue_id,
    description: combineDescriptionWithPrefix(
      tourDate.description_prefix,
      tour.tour_description || null,
    ),
    event_flyer: tourDate.event_flyer || null,
    event_flyers: tourDate.event_flyers || null,
    tour_flyer: tourFlyers[0]?.filename || null,
    tour_flyers: tourFlyers,
    video_trailer: tourDate.video_trailer || tour.video_trailer || null,
    fb_event: tourDate.fb_event || null,
    ticket_url: tourDate.ticket_url || null,
    // Per-date event page link (tourDate.event_url) — createEventData()
    // maps this to `link`, which renders as the website icon.
    event_url: tourDate.event_url || null,
    isCancelled: !!tourDate.isCancelled,
    isSoldOut: !!tourDate.isSoldOut,
  };
}

/**
 * Build the merged event object for a single touring-show date.
 * Used by both processRepertoireShows() and searchAllUpcoming().
 *
 * @param {object} show     - The show record from repertoire_shows.
 * @param {string} showKey  - The show's key.
 * @param {object} showDate - One entry from show.show_dates[].
 * @returns {object}
 */
function buildShowMergedEvent(show, showKey, showDate) {
  return {
    name: show.name,
    showname: show.showname,
    touring_show_id: showKey,
    performer_id: show.performer_id,
    date: showDate.date,
    time: showDate.time || show.time || null,
    price: showDate.price || show.price || null,
    venue_id: showDate.venue_id,
    club: showDate.club || show.club || null,
    description: combineDescriptionWithPrefix(
      showDate.description_prefix,
      show.description || null,
    ),
    event_flyer: showDate.event_flyer || null,
    event_flyers: showDate.event_flyers || null,
    touring_event_flyer: show.touring_event_flyer || null,
    video_trailer: showDate.video_trailer || show.video_trailer || null,
    fb_event: showDate.fb_event || null,
    ticket_url: showDate.ticket_url || null,
    isRepertoireShow: true,
    isStoryWalk: !!show.isStoryWalk,
    isCancelled: !!showDate.isCancelled,
    isSoldOut: !!showDate.isSoldOut,
  };
}

/** @returns {string} Performer display name, or "" if not found. */
function resolvePerformerName(performer_id) {
  if (!performer_id) return "";
  const { record } = resolvePerformerDisplay(performer_id, performersLookup);
  return record?.name || "";
}

/**
 * Same as resolvePerformerName(), but for every performer credited on a
 * record — performerIdsOf() (shared_utils.js) normalises performer_id
 * (singular) / performer_ids (plural), so a co-headlined tour/show/event
 * resolves every name instead of just the first-declared field.
 * @returns {string} Space-joined names, or "" if none resolve.
 */
function resolvePerformerNames(entity) {
  return performerIdsOf(entity)
    .map((id) => resolvePerformerName(id))
    .filter(Boolean)
    .join(" ");
}

/** @returns {{venueName: string, venueLocation: string}} */
function resolveVenue(venue_id) {
  const venue = venue_id && venuesLookup[venue_id];
  return {
    venueName: venue?.name || "",
    venueLocation: venue?.full_address || "",
  };
}

/** Search text for a tour date. Used only by searchAllUpcoming(). */
function buildTourSearchText(tour, tourDate) {
  const performerName = resolvePerformerNames(tour);
  const { venueName, venueLocation } = resolveVenue(tourDate.venue_id);
  return `${tour.name} ${tour.tour_name || ""} ${performerName} ${tour.tour_description || ""} ${venueName} ${venueLocation} ${tourDate.time || ""} ${tourDate.price || ""}`.toLowerCase();
}

/** Search text for a touring show date. Used only by searchAllUpcoming(). */
function buildShowSearchText(show, showDate) {
  const performerName = resolvePerformerNames(show);
  const { venueName, venueLocation } = resolveVenue(showDate.venue_id);
  return `${show.name} ${show.showname || ""} ${performerName} ${show.description || ""} ${venueName} ${venueLocation} ${showDate.time || ""} ${showDate.price || ""}`.toLowerCase();
}

/** Search text for a flat specificEvent or musicEvent. Used only by searchAllUpcoming(). */
function buildEventSearchText(event) {
  const performerName = resolvePerformerNames(event);
  const { venueName, venueLocation } = resolveVenue(event.venue_id);
  return `${event.name} ${performerName} ${venueName} ${venueLocation} ${event.time || ""} ${event.price || ""}`.toLowerCase();
}

/**
 * Search text for a recurring event (storyclub, folk night, Irish session).
 * Used only by searchRecurringEvents().
 *
 * Recurring events store their venue via venue_id rather than a flat .location
 * field, so we dereference through venuesLookup here. Events with
 * alternate_locations (e.g. rotating between two venues on odd/even months)
 * include all alternate venue names so a search for either venue finds the event.
 */
function buildRecurringEventSearchText(event) {
  const { venueName, venueLocation } = resolveVenue(event.venue_id);

  // Collect any alternate venue names so searches for either venue hit this event
  const alternateVenueText = Object.values(event.alternate_locations || {})
    .map((alt) => {
      const { venueName: n, venueLocation: a } = resolveVenue(alt.venue_id);
      return `${n} ${a}`;
    })
    .join(" ");

  return `${event.name} ${event.club || ""} ${venueName} ${venueLocation} ${alternateVenueText} ${event.time || ""} ${event.price || ""}`.toLowerCase();
}

/**
 * Build a festival data object from raw festival data and a resolved venue.
 * Used by both processFestivals() and searchAllUpcoming() to avoid duplication.
 *
 * @param {string} festKey   - The festival's key in eventsData.festivals.
 * @param {object} fest      - The raw festival record.
 * @param {object} venue     - The resolved venue object (may be empty {}).
 * @param {Date}   festStart - Pre-parsed start date.
 * @param {Date}   festEnd   - Pre-parsed end date.
 * @returns {object}
 */
function buildFestivalData(festKey, fest, venue, festStart, festEnd) {
  const location = venue.full_address || venue.name || "";

  const performerNames = (fest.performers || [])
    .map((p) => performersLookup[p.performer_id]?.name || null)
    .filter(Boolean);
  const performerStr = performerNames.length
    ? performerNames.join(", ") + (fest.performers_tbc ? " + more TBA" : "")
    : null;

  return {
    isFestival: true,
    primary_type: fest.primary_type || "storytelling",
    name: fest.name,
    festival_id: festKey,
    start_date: festStart,
    end_date: festEnd,
    date: festStart, // used for sort order
    location: location,
    latlon: venue.latlon || null,
    venue_url: venue.url || null,
    performer: performerStr,
    ticket_url: fest.ticket_url || null,
    facebook: fest.facebook || null,
    website: fest.website || null,
    description: fest.description || null,
    event_flyer: fest.event_flyer || null,
    event_flyers: getEventLevelFlyers(fest),
    schedule_populated:
      Array.isArray(fest.schedule) && fest.schedule.length > 0,
    stage_count: Array.isArray(fest.stages) ? fest.stages.length : 0,
  };
}

// A repertoire show's isMusic / isPoetry (same precedence as TOUR_TYPE_FLAGS
// and classifyPerformanceType(): music first) decide its event type before
// the isSpecial/storyclub fallback.
function getRepertoireShowEventType(show) {
  if (show.isMusic) return EVENT_TYPES.MUSIC;
  if (show.isPoetry) return EVENT_TYPES.POETRY;
  return show.isSpecial ? "special" : "storyclub";
}

async function processRepertoireShows(startDate, endDate) {
  const repertoireShows = eventsData.repertoire_shows || {};

  for (const showKey in repertoireShows) {
    const show = repertoireShows[showKey];
    const eventType = getRepertoireShowEventType(show);

    await forEachDateInRange(
      show.show_dates,
      startDate,
      endDate,
      `touring show in ${show.name}`,
      async (showDate, eventDate) => {
        const mergedEvent = buildShowMergedEvent(show, showKey, showDate);
        const eventData = createEventData(mergedEvent, eventDate, eventType);
        allEventsData.push(eventData);
        await addMarkerForEvent(eventData);
      },
    );
  }
}

async function processTourEvents(startDate, endDate) {
  const tours = eventsData.tours || {};

  for (const tourKey in tours) {
    const tour = tours[tourKey];

    const eventType = getTourEventType(tour);
    if (!eventType) continue;

    await forEachDateInRange(
      tour.tour_dates,
      startDate,
      endDate,
      `tour event in ${tour.name}`,
      async (tourDate, eventDate) => {
        const mergedEvent = buildTourMergedEvent(tour, tourKey, tourDate);
        const eventData = createEventData(mergedEvent, eventDate, eventType);
        allEventsData.push(eventData);
        await addMarkerForEvent(eventData);
      },
    );
  }
}

async function processSpecialEvents(events, typ, startDate, endDate) {
  for (const event of events || []) {
    // If datetimes array is present, expand it; otherwise fall back to single date
    const hasDatetimes =
      Array.isArray(event.datetimes) && event.datetimes.length > 0;
    if (!hasDatetimes && !event.date) {
      console.warn(`Missing date for ${typ} event:`, event);
      continue;
    }

    const expanded = expandDatetimes(event);
    for (const { flatEvent, date: eventDate } of expanded) {
      if (!eventDate) {
        console.warn(`Invalid date format for ${typ} event:`, event);
        continue;
      }
      if (eventDate >= startDate && eventDate <= endDate) {
        const eventData = createEventData(flatEvent, eventDate, typ);
        // These are the only events findEventById()/resolveEventId()
        // (shared_utils.js/event.js) can actually resolve a permalink for
        // — tour dates and repertoire-show dates are processed elsewhere
        // (processTourEvents()/processRepertoireShows() below) and never
        // reach this function. hasEventPage additionally requires the
        // record's own plain `.date` field (not just `.datetimes`), since
        // a datetimes-derived clone has `.date` cleared to undefined by
        // expandDatetimes() above and event.js's own resolvableFlatEvents()
        // can't resolve those either — see performers.js's identical
        // caveat on this same point.
        eventData.eventId = flatEvent.eventId || null;
        eventData.hasEventPage = !!flatEvent.date;
        allEventsData.push(eventData);
        await addMarkerForEvent(eventData);
      }
    }
  }
}

// Cancellation + reschedule detection used to be ~100 lines here,
// independently reimplementing what storyclub.js's scheduledOccurrencesInRange
// did — except this version could actually infer a reschedule (storyclub.js's
// couldn't), which is exactly the behaviour gap the two versions used to have.
// Now both draw on the same RecurrenceEngine.scheduledOccurrencesInRange(),
// so a rescheduled club night looks the same everywhere on the site.
async function processRecurringEvents(events, eventType, startDate, endDate) {
  for (const event of events || []) {
    const occurrences = RecurrenceEngine.scheduledOccurrencesInRange(
      event.schedule,
      startDate,
      endDate,
      event.exceptions || [],
    );

    for (const occ of occurrences) {
      const date = occ.date;
      // Lapsed club / past its end_date: no meetings after the cut-off.
      if (!clubIsActiveOn(event, date)) continue;
      const eventData = createEventData(event, date, eventType);

      // Feature slots (unchanged)
      if (eventData.feature_slots?.length > 0) {
        const dd = String(date.getDate()).padStart(2, "0");
        const mm = String(date.getMonth() + 1).padStart(2, "0");
        const yyyy = date.getFullYear();
        const dateStr = `${dd}/${mm}/${yyyy}`;
        const slot = eventData.feature_slots.find((s) => s[0] === dateStr);
        if (slot?.[1]) {
          const { id: guestId, record: guestRecord } = resolvePerformerDisplay(
            slot[1],
            performersLookup,
          );
          if (guestRecord) {
            eventData.featured_guest = {
              id: guestId,
              name: guestRecord.name,
              url: guestRecord.url || null,
            };
          }
        }
      }

      if (occ.status === "cancelled") {
        eventData.isCancelled = true;
      } else if (occ.status === "moved_from") {
        eventData.isRescheduledAway = true;
        eventData.rescheduledTo = occ.movedTo;
        eventData.rescheduledToStr = occ.movedTo.toLocaleDateString("en-GB", {
          weekday: "short",
          day: "numeric",
          month: "short",
          year: "numeric",
        });
      } else if (occ.status === "moved_to") {
        eventData.isRescheduled = true;
      }

      allEventsData.push(eventData);
      await addMarkerForEvent(eventData);
    }
  }
}

/**
 * Merge duplicate tour dates in allEventsData.
 * When the same performer appears on the same date in multiple tours,
 * collapse them into one event with all tour_ids collected into an array.
 * Non-tour events are always kept as-is.
 */
function mergeDuplicateTourDates() {
  const mergeMap = new Map();
  for (const evt of allEventsData) {
    if (!evt.tour_id) {
      mergeMap.set(Symbol(), evt); // non-tour events: always keep as-is
      continue;
    }
    // Include venue_id in key: same performer on same day at different venues
    // are separate events; same performer on same day at the SAME venue are
    // multiple show-times that should be collapsed into one card.
    const key = `${evt.performer_id || evt.name}|${evt.date.toISOString()}|${evt.venue_id || ""}`;
    if (mergeMap.has(key)) {
      const existing = mergeMap.get(key);
      // Only push tour_id if not already present (avoid duplicates)
      if (!existing.tour_ids.includes(evt.tour_id)) {
        existing.tour_ids.push(evt.tour_id);
      }
      // Collect the additional show time alongside its ticket URL and price.
      // Only build show_times when we have at least one real time value.
      if (evt.time || existing.time) {
        if (!existing.show_times) {
          existing.show_times = [];
          if (existing.time) {
            existing.show_times.push({
              time: existing.time,
              ticket_url: existing.ticket_url,
              price: existing.price,
            });
          }
        }
        if (evt.time) {
          existing.show_times.push({
            time: evt.time,
            ticket_url: evt.ticket_url,
            price: evt.price,
          });
        }
        // Clear the top-level fields — they are now in show_times
        existing.time = null;
        existing.ticket_url = null;
        existing.price = null;
      }
    } else {
      evt.tour_ids = [evt.tour_id];
      mergeMap.set(key, evt);
    }
  }
  allEventsData = Array.from(mergeMap.values());
}

async function processFestivals(startDate, endDate) {
  const festivals = eventsData.festivals || {};

  for (const [festKey, fest] of Object.entries(festivals)) {
    const festStart = parseDateString(fest.start_date);
    const festEnd = parseDateString(fest.end_date);

    if (!festStart || !festEnd) {
      console.warn(`Festival ${festKey} missing valid start/end date`);
      continue;
    }

    // Show whenever the festival overlaps with the current view window at all
    if (festStart > endDate || festEnd < startDate) continue;

    const venue = venuesLookup[fest.venue_id] || {};
    const festData = buildFestivalData(
      festKey,
      fest,
      venue,
      festStart,
      festEnd,
    );

    allEventsData.push(festData);
    await addMarkerForEvent(festData);
  }
}

async function displayEvents(startDate, endDate) {
  if (!eventsData) {
    console.error("Events data not loaded");
    return;
  }
  // Safety net: never expand an invalid or absurd range (hand-typed date
  // inputs, or a malformed ?start=/&end= in a link).
  if (!isUsableDate(startDate) || !isUsableDate(endDate)) {
    console.warn("displayEvents: ignoring invalid date range", startDate, endDate);
    return;
  }

  allEventsData = [];
  markers = map ? clearMarkers(map, markers) : [];

  // Process all recurring event types with one function
  await processRecurringEvents(
    eventsData.clubs,
    "storyclub",
    startDate,
    endDate,
  );
  await processRecurringEvents(
    eventsData.folkNights,
    "folk",
    startDate,
    endDate,
  );
  await processRecurringEvents(
    eventsData.irishSessions,
    "session",
    startDate,
    endDate,
  );

  // Process one-off events (these don't have schedules/exceptions)
  for (const { dataKey, type } of FLAT_EVENT_SOURCES) {
    await processSpecialEvents(eventsData[dataKey], type, startDate, endDate);
  }

  // Add tour dates
  await processTourEvents(startDate, endDate);

  // Add touring show dates
  await processRepertoireShows(startDate, endDate);

  // Add festival entries (show if date range overlaps at all)
  await processFestivals(startDate, endDate);

  mergeDuplicateTourDates();
  allEventsData.sort((a, b) => a.date - b.date);

  renderEventsList(allEventsData);
  fitMapToEvents();
}

function togglePinMapView() {
  // Nothing to pin until the (lazily loaded) map exists.
  if (!map) {
    document.getElementById("pinMapView").checked = false;
    mapViewPinned = false;
    return;
  }
  mapViewPinned = document.getElementById("pinMapView").checked;

  if (mapViewPinned) {
    // Save current map view
    pinnedMapView = {
      center: map.getCenter(),
      zoom: map.getZoom(),
    };
    console.log("Map view pinned:", pinnedMapView);
  } else {
    pinnedMapView = null;
    console.log("Map view unpinned - fitting to current events");
    // When unpinning, immediately fit to current events
    fitMapToEvents();
  }
}

function fitMapToEvents() {
  // The map loads lazily — ensureMapInitialized() calls this again once it
  // exists.
  if (!map) return;

  // If map view is pinned, don't auto-zoom
  if (mapViewPinned && pinnedMapView) {
    map.setView(pinnedMapView.center, pinnedMapView.zoom);
    return;
  }

  // Get all events with valid coordinates
  const eventsWithCoords = allEventsData.filter((event) => event.coords);

  if (eventsWithCoords.length === 0) {
    // No events with coordinates, zoom to UK
    map.setView([53.0, -2.0], 6);
    return;
  }

  if (eventsWithCoords.length === 1) {
    // Only one event, zoom to it
    const event = eventsWithCoords[0];
    map.setView([event.coords.lat, event.coords.lon], 12);
    return;
  }

  // Multiple events - fit bounds to show all
  const bounds = L.latLngBounds(
    eventsWithCoords.map((event) => [event.coords.lat, event.coords.lon]),
  );
  map.fitBounds(bounds, { padding: [50, 50] });
}

// Color coding: grey for story clubs, green for special events, blue for music,
// magenta for poetry (chosen over pastel pink for contrast against the
// existing green/grey/indigo/brown palette, and to read as "punk" rather
// than soft/gentle). music/poetry are pulled from PERFORMANCE_TYPE_COLOURS
// (shared_utils.js) — the single source of truth also used by the tours,
// performers, venues, and flyers pages — so a colour only needs updating
// in one place.
const EVENT_COLORS = {
  session: "#90ee90",
  folk: "#8b4513",
  music: PERFORMANCE_TYPE_COLOURS.music,
  poetry: PERFORMANCE_TYPE_COLOURS.poetry,
  special: "#4CAF50",
  storyclub: "#808080",
  festival: "#1b5e20",
  storywalk: "#6b7280",
  default: "#808080",
};

const EVENT_MARKER_CONFIG = {
  session: { radius: 8, fillOpacity: 0.8 },
  folk: { radius: 8, fillOpacity: 0.8 },
  music: { radius: 8, fillOpacity: 0.8 },
  poetry: { radius: 8, fillOpacity: 0.8 },
  special: { radius: 8, fillOpacity: 0.8 },
  storyclub: { radius: 8, fillOpacity: 0.7 },
  festival: { radius: 11, fillOpacity: 0.9 },
  storywalk: { radius: 8, fillOpacity: 0.8 },
  default: { radius: 5, fillOpacity: 0.8 },
};

// Helper function to get event type
function getEventType(eventData) {
  if (eventData.isFestival) return EVENT_TYPES.FESTIVAL;
  // Checked before isSpecial/isStoryclub: a story walk's eventData also has
  // one of those set (see buildShowMergedEvent()/processRepertoireShows() —
  // a repertoireShow's isSpecial flag decides its underlying eventType
  // string independently of isStoryWalk), so this must win the race, not
  // fall through to "special"/"storyclub".
  if (eventData.isStoryWalk) return EVENT_TYPES.STORY_WALK;
  if (eventData.isSession) return EVENT_TYPES.SESSION;
  if (eventData.isFolk) return EVENT_TYPES.FOLK;
  if (eventData.isMusic) return EVENT_TYPES.MUSIC;
  if (eventData.isPoetry) return EVENT_TYPES.POETRY;
  if (eventData.isSpecial) return EVENT_TYPES.SPECIAL;
  if (eventData.isStoryclub) return EVENT_TYPES.STORYCLUB;
  return "default";
}

function addEventTypeClasses(element, eventData) {
  const type = getEventType(eventData);
  if (type !== "default") {
    element.classList.add(type);
  }
}

async function addMarkerForEvent(eventData) {
  // Check if latlon is provided directly
  let coords;

  // Accept [lat, lon]
  if (Array.isArray(eventData.latlon) && eventData.latlon.length === 2) {
    coords = {
      lat: eventData.latlon[0],
      lon: eventData.latlon[1],
    };
  }

  // Accept { lat, lon }
  else if (
    eventData.latlon &&
    typeof eventData.latlon === "object" &&
    "lat" in eventData.latlon &&
    "lon" in eventData.latlon
  ) {
    coords = {
      lat: eventData.latlon.lat,
      lon: eventData.latlon.lon,
    };
  } else {
    console.warn(
      `No usable coordinates for event: ${eventData.name} at ${eventData.location}`,
    );
    return;
  }

  if (coords) {
    // Always record the coordinates — the list's viewport filtering and
    // fitMapToEvents() read eventData.coords whether or not the map exists.
    eventData.coords = coords;

    // The marker itself needs Leaflet, which loads lazily. If the map isn't
    // ready yet, ensureMapInitialized() → redrawAllMarkers() draws it later.
    if (map) createMarkerForEvent(eventData);
  }
}

// Adds a map marker for an event whose .coords has already been set.
// Requires the map to exist.
function createMarkerForEvent(eventData) {
  const { coords } = eventData;
  const eventType = getEventType(eventData);
  const markerColor = EVENT_COLORS[eventType];
  const markerConfig = EVENT_MARKER_CONFIG[eventType];

  const marker = L.circleMarker([coords.lat, coords.lon], {
    radius: markerConfig.radius,
    fillColor: markerColor,
    color: "#fff",
    weight: 2,
    opacity: 1,
    fillOpacity: markerConfig.fillOpacity,
  }).addTo(map);

  marker.bindPopup(createSafePopup(eventData));
  marker.eventData = eventData;

  marker.on("click", () => {
    highlightEvent(eventData);
  });

  markers.push(marker);
}

function updateMapView() {
  // Filter events by map bounds
  const bounds = map.getBounds();
  // How many located events fall outside the current map area (and so are
  // left out of the list). Drives the "map zoomed in — reset" notice in the
  // pinned list toolbar; see updateMapFilterNotice().
  let hiddenByMap = 0;
  const visibleEvents = allEventsData.filter((event) => {
    // Always show festivals — they span multiple days/locations and
    // shouldn't be hidden just because the map isn't centred on them
    if (event.isFestival) return true;
    // Always show events with "Various" location and no coords
    if (
      !event.coords &&
      event.location &&
      event.location.startsWith("Various")
    ) {
      return true;
    }
    if (!event.coords) return false;
    const inView = bounds.contains([event.coords.lat, event.coords.lon]);
    if (!inView) hiddenByMap++;
    return inView;
  });

  console.log(
    `Events in map view: ${visibleEvents.length} of ${allEventsData.length}`,
  );
  renderEventsList(visibleEvents, hiddenByMap);
}

/**
 * Show or hide the "map zoomed in" notice in the pinned list toolbar.
 * Zooming the map (e.g. by clicking an event card) narrows the list to the
 * events inside the map area, which is easy to miss — especially on mobile,
 * where the map sits above the list and is usually scrolled out of view —
 * so say so, and offer a one-tap way back (resetMapView()).
 * @param {number} hiddenCount events with coordinates outside the map area
 */
function updateMapFilterNotice(hiddenCount) {
  const notice = document.getElementById("mapFilterNotice");
  const text = document.getElementById("mapFilterNoticeText");
  if (!notice || !text) return;
  if (hiddenCount > 0) {
    text.textContent = `Map zoomed in: ${hiddenCount} event${hiddenCount === 1 ? "" : "s"} outside this area not shown.`;
    notice.hidden = false;
  } else {
    notice.hidden = true;
  }
}

/**
 * Take the map back to its overall view: fit every event in the current
 * date range (or, if the visitor has pinned a view, return to that pinned
 * view — fitMapToEvents() handles both). The map's own moveend handler
 * (updateMapView) then restores the full list and clears the notice.
 */
function resetMapView() {
  if (!map) return;
  fitMapToEvents();
}

/**
 * Adds a small "reset view" button under the map's zoom buttons — the
 * map-side counterpart of the "Reset map view" button in the list toolbar.
 * Called once, right after the (lazily loaded) map is created.
 */
function addResetMapControl() {
  if (!map || !window.L) return;
  const ResetControl = L.Control.extend({
    options: { position: "topleft" },
    onAdd() {
      const bar = L.DomUtil.create(
        "div",
        "leaflet-bar leaflet-control map-reset-control",
      );
      const btn = L.DomUtil.create("a", "map-reset-control-btn", bar);
      btn.href = "#";
      btn.setAttribute("role", "button");
      btn.title = "Reset map view (show all events)";
      btn.setAttribute("aria-label", "Reset map view");
      btn.innerHTML =
        '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false">' +
        '<path d="M3 9V3h6M21 9V3h-6M3 15v6h6M21 15v6h-6" fill="none" ' +
        'stroke="currentColor" stroke-width="2.5" stroke-linecap="round" ' +
        'stroke-linejoin="round"/></svg>';
      L.DomEvent.disableClickPropagation(bar);
      L.DomEvent.on(btn, "click", (e) => {
        L.DomEvent.preventDefault(e);
        resetMapView();
      });
      return bar;
    },
  });
  new ResetControl().addTo(map);
}

function toggleEventExpandable(eventId, event) {
  event.stopPropagation(); // Prevent map zoom when clicking the button
  const expandable = document.getElementById(eventId);
  if (expandable) {
    if (expandable.style.display === "none") {
      expandable.style.display = "block";
    } else {
      expandable.style.display = "none";
    }
  }
}

// ICON_SVG — defined in shared_utils.js

// createIcon() — defined in shared_utils.js

function createEventElement(event) {
  const eventDiv = document.createElement("div");
  eventDiv.className = "event";
  addEventTypeClasses(eventDiv, event);
  if (event.isCancelled) {
    eventDiv.classList.add("event-cancelled");
  }

  if (event.isSoldOut) {
    eventDiv.classList.add("event-soldout");
  }

  if (event.isRescheduledAway) {
    eventDiv.classList.add("event-rescheduled");
  }

  // Grey out past events (mirrors the tour page's "date-past" treatment).
  // This is applied unconditionally, independent of the "Hide past events"
  // checkbox — that checkbox only controls whether past events are
  // filtered out of the list entirely (see filterEvents()); when it's left
  // unchecked, past events still show, just visibly dimmed.
  if (event.date instanceof Date && event.date < getTodayMidnight()) {
    eventDiv.classList.add("date-past");
  }

  // Add click handler
  if (event.coords?.lat && event.coords?.lon) {
    eventDiv.onclick = () => zoomToEvent(event.coords.lat, event.coords.lon);
  }

  eventDiv.setAttribute(
    "data-event-id",
    `${escapeHtml(event.name)}-${event.date.getTime()}`,
  );

  // Build event content
  eventDiv.appendChild(createEventHeader(event));

  if (event.performer) {
    eventDiv.appendChild(createPerformerSection(event));
  }

  // Featured guest slot (e.g. "feat. Lisa Schneidau") for story club recurring events
  if (event.featured_guest) {
    const featDiv = document.createElement("div");
    featDiv.className = "event-featured-guest";
    const guestUrl = event.featured_guest.url
      ? sanitizeUrl(event.featured_guest.url)
      : null;
    const profileUrl = `performers.html?performer=${encodeURIComponent(event.featured_guest.id)}`;
    featDiv.appendChild(document.createTextNode("feat. "));
    const nameEl = document.createElement("a");
    nameEl.href = guestUrl || profileUrl;
    if (guestUrl) {
      nameEl.target = "_blank";
      nameEl.rel = "noopener noreferrer";
    }
    nameEl.textContent = event.featured_guest.name;
    nameEl.onclick = (e) => e.stopPropagation();
    featDiv.appendChild(nameEl);
    // Small profile-page icon
    const profLink = document.createElement("a");
    profLink.href = profileUrl;
    profLink.className = "venue-page-link";
    profLink.title = `View ${event.featured_guest.name} profile`;
    profLink.textContent = "i";
    profLink.onclick = (e) => e.stopPropagation();
    featDiv.appendChild(document.createTextNode(" "));
    featDiv.appendChild(profLink);
    eventDiv.appendChild(featDiv);
  }

  if (event.location) {
    eventDiv.appendChild(createLocationSection(event));
  }

  eventDiv.appendChild(createDateSection(event));

  const ticketsSection = createTicketsSection(event);
  if (ticketsSection) {
    eventDiv.appendChild(ticketsSection);
  }

  const expandable = createExpandableSection(event);
  if (expandable) {
    eventDiv.appendChild(expandable);
  }

  return eventDiv;
}

function createEventHeader(event) {
  const header = document.createElement("div");
  header.className = "event-name";

  // Club name: link to their own website if they have one, else plain text
  if (event.isStoryclub && event.link) {
    const nameLink = createExternalLink(event.link, event.name, {
      style:
        "color:inherit;text-decoration:none;border-bottom:1px dotted rgba(0,0,0,0.3);",
    });
    if (nameLink) header.appendChild(nameLink);
  } else {
    header.appendChild(document.createTextNode(event.name));
  }

  // Info icon → club page (for any story club with an id)
  if (event.isStoryclub && event.club) {
    const infoLink = document.createElement("a");
    infoLink.href = `storyclub.html?club=${encodeURIComponent(event.club)}`;
    infoLink.title = `More about ${event.name}`;
    infoLink.className = "event-club-info-link";
    infoLink.addEventListener("click", (e) => e.stopPropagation());
    infoLink.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" class="event-club-info-icon">
      <circle cx="10" cy="10" r="10" fill="#1976d2"/>
      <text x="10" y="15" text-anchor="middle" font-family="Arial,sans-serif" font-size="13" font-weight="bold" fill="white">i</text>
    </svg>`;
    header.appendChild(infoLink);
  }

  // Add badges

  if (event.isSoldOut) {
    header.appendChild(document.createTextNode(" "));
    const soldOutBadge = createBadge("❌ SOLD OUT");
    soldOutBadge.className = "event-badge event-badge-sold-out";
    header.appendChild(soldOutBadge);
  }

  if (event.isCancelled) {
    header.appendChild(document.createTextNode(" "));
    const cancelBadge = createBadge("❌ CANCELLED");
    cancelBadge.className = "event-badge event-badge-cancelled";
    header.appendChild(cancelBadge);
  }

  if (event.isRescheduledAway) {
    header.appendChild(document.createTextNode(" "));
    const cancelBadge = createBadge("❌ RESCHEDULED");
    cancelBadge.className = "event-badge event-badge-cancelled";
    header.appendChild(cancelBadge);
  }

  if (event.isFolk && event.storiesWelcome) {
    header.appendChild(document.createTextNode(" "));
    header.appendChild(createBadge("📖 Stories Welcome"));
  }

  if (event.isFolk && event.byInvitation) {
    header.appendChild(document.createTextNode(" "));
    header.appendChild(createBadge("By Invitation"));
  }

  if (event.isStoryWalk) {
    header.appendChild(document.createTextNode(" "));
    header.appendChild(createBadge("Story Walk"));
  } else if (event.isRepertoireShow) {
    header.appendChild(document.createTextNode(" "));
    header.appendChild(createBadge("Repertoire Show"));
  }

  if (event.wider_event) {
    const fest = (eventsData.festivals || {})[event.wider_event];
    const label = fest?.short_name || fest?.name || event.wider_event;
    header.appendChild(document.createTextNode(" "));
    const weBadge = document.createElement("a");
    weBadge.href = `festival.html?festival=${encodeURIComponent(event.wider_event)}`;
    weBadge.className = "event-badge event-wider-event-badge";
    weBadge.title = `Part of ${fest?.name || event.wider_event}`;
    weBadge.textContent = `🎪 ${label}`;
    weBadge.addEventListener("click", (e) => e.stopPropagation());
    header.appendChild(weBadge);
  }

  // Add icons
  header.appendChild(createIconsContainer(event));

  return header;
}

function createIconsContainer(event) {
  const container = document.createElement("span");

  if (event.link) {
    createIcon(container, "website", event.link);
  }

  if (event.email) {
    createIcon(container, "email", `mailto:${event.email}`);
  }

  if (event.facebook) {
    createIcon(container, "facebook", normaliseFacebookUrl(event.facebook));
  }

  // "View event page" — only for flat one-off specific/music/poetry events
  // that findEventById() (event.js) can actually resolve a permalink for;
  // see the hasEventPage comment in processSpecialEvents() above. Sits in
  // this same icon row as website/email/facebook (.event-link is sized
  // and coloured by shared-styles.css, same as those three). Built as a
  // plain relative link rather than via createIcon() — createIcon()
  // resolves its url through sanitizeUrl(), which anchors a relative URL
  // to window.location.origin and so would drop the current directory
  // path on a site not hosted at the domain root. Same approach
  // storyclub.js's own internal "Link" icon (to storyclub.html?club=...)
  // already uses, for the same reason.
  if (event.hasEventPage) {
    const a = document.createElement("a");
    a.href = `event.html?event=${encodeURIComponent(resolveEventId(event, event.date))}`;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.className = "event-link";
    a.title = "View event page";
    a.setAttribute("aria-label", "View event page");
    a.onclick = (e) => e.stopPropagation();
    a.innerHTML = ICON_SVG.link;
    container.appendChild(a);
  }

  return container;
}

function createPerformerSection(event) {
  const performerDiv = document.createElement("div");
  performerDiv.className = "event-performer";

  const profileIds = event.performer_ids?.length
    ? event.performer_ids
    : event.performer_id
      ? [event.performer_id]
      : [];

  if (profileIds.length > 0) {
    // Build name + info-icon pairs one by one
    profileIds.forEach((id, index) => {
      const { id: resolvedId, record: perf } = resolvePerformerDisplay(
        id,
        performersLookup,
      );

      if (index > 0) {
        performerDiv.appendChild(document.createTextNode(", "));
      }

      // Name: linked to performer URL if available, otherwise plain text
      const name = perf?.name || event.performer || "";
      const perfUrl = perf?.url ? sanitizeUrl(perf.url) : null;

      if (perfUrl && profileIds.length === 1) {
        // Single performer with an external URL — wrap name in a link
        const strong = document.createElement("strong");
        strong.textContent = name;
        const performerLink = createExternalLink(perfUrl, strong, {
          className: "event-performer-link",
        });
        if (performerLink) {
          performerDiv.appendChild(performerLink);
        } else {
          performerDiv.appendChild(document.createTextNode(name));
        }
      } else {
        performerDiv.appendChild(document.createTextNode(name));
      }

      // Info icon immediately after this name
      const perfPageLink = document.createElement("a");
      perfPageLink.href = `performers.html?performer=${encodeURIComponent(resolvedId)}`;
      perfPageLink.className = "venue-page-link";
      perfPageLink.title = `View ${perf?.name || "performer"} profile`;
      perfPageLink.textContent = "i";
      perfPageLink.onclick = (e) => e.stopPropagation();
      performerDiv.appendChild(perfPageLink);

      if (isTicketedEvent(event) && event.club) {
        performerDiv.appendChild(document.createTextNode(" ["));

        const clubLink = document.createElement("a");
        clubLink.href = `storyclub.html?club=${encodeURIComponent(event.club)}`;
        clubLink.title = `View ${event.club} club page`;
        clubLink.className = "event-club-link";
        clubLink.style.cssText =
          "color:inherit;text-decoration:none;border-bottom:1px dotted rgba(255,255,255,0.6);";
        clubLink.textContent = event.club;
        clubLink.addEventListener("click", (e) => e.stopPropagation());
        performerDiv.appendChild(clubLink);

        performerDiv.appendChild(document.createTextNode("] "));

        //const presents = document.createElement("em");
        //presents.textContent = "presents";
        //performerDiv.appendChild(presents);

        //performerDiv.appendChild(document.createTextNode(" "));
      }
    });
  } else {
    // No performer_ids at all — fall back to plain text
    performerDiv.textContent = event.performer || "";
  }

  return performerDiv;
}

function createLocationSection(event) {
  // createVenueElement() defined in shared_utils.js
  // Build a compatible venue-like object from event fields
  // Also append a venue page link if we have a venue_id
  const venueEl = createVenueElement({
    url: event.venue_url || null,
    full_address: event.location || "",
    name: event.location || "",
  });
  if (event.venue_id) {
    const venuePageLink = document.createElement("a");
    venuePageLink.href = `venues.html?venue=${encodeURIComponent(event.venue_id)}`;
    venuePageLink.className = "venue-page-link";
    venuePageLink.title = "View venue page";
    venuePageLink.textContent = "i";
    venuePageLink.onclick = (e) => e.stopPropagation();
    venueEl.appendChild(venuePageLink);
  }
  return venueEl;
}

function createDateSection(event) {
  const dateDiv = document.createElement("div");
  dateDiv.className = "event-date";

  const dayName = DAYS_OF_WEEK[event.date.getDay()];
  const day = event.date.getDate();
  const month = MONTHS_SHORT[event.date.getMonth()];
  const year = event.date.getFullYear();

  const displaySchedule =
    event.schedule && typeof event.schedule === "object"
      ? event.schedule.type
      : event.schedule;

  const scheduleText = displaySchedule ? ` (${displaySchedule})` : "";

  let dateText = `${dayName}, ${day} ${month} ${year}`;
  if (!event.isRescheduled) {
    dateText += scheduleText;
  }

  if (event.isCancelled) {
    const cancelledSpan = document.createElement("span");
    cancelledSpan.className = "event-date-cancelled";
    cancelledSpan.textContent = `${dayName}, ${day} ${month} ${year} ${scheduleText}`;
    dateDiv.appendChild(cancelledSpan);
  } else if (event.rescheduledTo) {
    const rescheduledSpan = document.createElement("span");
    rescheduledSpan.className = "event-date-rescheduled-notice";
    rescheduledSpan.textContent = ` (Rescheduled to ${event.rescheduledToStr})`;
    dateDiv.appendChild(rescheduledSpan);
  } else {
    dateDiv.appendChild(document.createTextNode(dateText));

    if (event.isRescheduled) {
      const usuallySpan = document.createElement("span");
      usuallySpan.className = "event-date-usually";
      usuallySpan.textContent = ` (usually ${scheduleText})`;
      dateDiv.appendChild(usuallySpan);
    }
  }

  if (Array.isArray(event.show_times) && event.show_times.length > 0) {
    // Multiple show-times on same day/venue — render as "• 3.30pm / 7.30pm"
    // with per-show price appended if it differs between shows.
    const allSamePrice = event.show_times.every(
      (st) => (st.price || "") === (event.show_times[0].price || ""),
    );
    const timeParts = event.show_times.map((st) => {
      let part = st.time || "";
      if (!allSamePrice && st.price) part += ` (${st.price})`;
      return part;
    });
    dateDiv.appendChild(document.createTextNode(` • ${timeParts.join(" / ")}`));
    if (allSamePrice && event.show_times[0].price) {
      dateDiv.appendChild(
        document.createTextNode(` • ${event.show_times[0].price}`),
      );
    }
  } else {
    if (event.time) {
      dateDiv.appendChild(document.createTextNode(` • ${event.time}`));
    }
    if (event.price) {
      dateDiv.appendChild(document.createTextNode(` • ${event.price}`));
    }
  }

  return dateDiv;
}

function createTicketsSection(event) {
  if (!isTicketedEvent(event)) return null;

  // Multi-show case: show_times holds [{time, ticket_url, price}, ...]
  if (Array.isArray(event.show_times) && event.show_times.length > 0) {
    const ticketsDiv = document.createElement("div");
    ticketsDiv.className = "event-tickets";

    // Tour VIEW link(s) first — same for all shows
    const tourIdList = event.tour_ids || (event.tour_id ? [event.tour_id] : []);
    const uniqueTourIds = [...new Set(tourIdList)];
    for (let i = 0; i < uniqueTourIds.length; i++) {
      if (i > 0) {
        appendSeparator(ticketsDiv);
      }
      const tid = uniqueTourIds[i];
      const tourName =
        typeof toursLookup !== "undefined" && toursLookup[tid]?.tour_name
          ? toursLookup[tid].tour_name
          : "TOUR";
      const tourLink = document.createElement("a");
      tourLink.href = `tour_guide.html?tour=${tid}`;
      tourLink.target = "_blank";
      tourLink.textContent = `VIEW: ${tourName}`;
      tourLink.className = "tour-link";
      tourLink.addEventListener("click", (e) => e.stopPropagation());
      ticketsDiv.appendChild(tourLink);
    }

    // Per-show ticket links
    const showsWithTickets = event.show_times.filter(
      (st) => st.ticket_url && sanitizeUrl(st.ticket_url),
    );
    if (showsWithTickets.length > 0) {
      // Separator after tour links if any
      if (uniqueTourIds.length > 0) {
        appendSeparator(ticketsDiv);
      }
      // Label row: "Tickets:" then per-show links
      ticketsDiv.appendChild(document.createTextNode("Tickets: "));
      showsWithTickets.forEach((st, i) => {
        if (i > 0) {
          appendSeparator(ticketsDiv);
        }
        const safeUrl = sanitizeUrl(st.ticket_url);
        const a = document.createElement("a");
        a.href = safeUrl;
        a.target = "_blank";
        a.textContent = st.time ? `${st.time} show` : `Show ${i + 1}`;
        a.addEventListener("click", (e) => e.stopPropagation());
        ticketsDiv.appendChild(a);
      });
    }

    return ticketsDiv.children.length > 0 ? ticketsDiv : null;
  }

  // Single-show fallback
  // createTicketsElement() defined in shared_utils.js
  return createTicketsElement(event, event.isCancelled, event.isSoldOut);
}

function getExpandableContent(event) {
  // Get description using the proper lookup function
  const description = getEventDescription(event);

  const flyers = [];

  // event flyer(s) — event.event_flyers is the full de-duplicated list
  // resolved by createEventData() via getEventLevelFlyers(); render every
  // one, not just the first.
  (event.event_flyers || []).forEach((f) => {
    flyers.push({
      path: f.filename,
      basePath: "./storyclub_assets/event_flyers/",
      altSuffix: f.label || "event flyer",
    });
  });

  // club flyer(s) for this specific date — filenames in the club's flyers[]
  // list prefixed YYYY_MM_DD that match this occurrence's date. Shown ahead
  // of the generic club flyer since they're the more specific artwork.
  if (Array.isArray(event.club_dated_flyers)) {
    event.club_dated_flyers.forEach((filename) => {
      flyers.push({
        path: filename,
        basePath: "./storyclub_assets/event_flyers/",
        altSuffix: "flyer",
      });
    });
  }

  // club flyer
  if (event.club_flyer && event.club_flyer.trim()) {
    flyers.push({
      path: event.club_flyer,
      basePath: "./storyclub_assets/club_flyers/",
      altSuffix: "club flyer",
    });
  }

  // Tour flyer(s) - event.tour_flyers is the resolved list from
  // createEventData()/buildTourMergedEvent(); fall back to a direct tour
  // lookup for any caller that bypassed that path.
  let tourFlyers = Array.isArray(event.tour_flyers) ? event.tour_flyers : [];
  if (tourFlyers.length === 0 && event.tour_id && toursLookup[event.tour_id]) {
    tourFlyers = getTourLevelFlyers(toursLookup[event.tour_id]);
  }
  tourFlyers.forEach((f) => {
    flyers.push({
      path: f.filename,
      basePath: "./storyclub_assets/event_flyers/",
      altSuffix: f.label || "tour flyer",
    });
  });

  // Video trailer - check event first (already resolved from tour/show at
  // merge time), then fall back to a direct tour lookup for safety.
  // getYouTubeEmbedUrl() — defined in shared_utils.js — validates the URL
  // and converts it to a safe youtube-nocookie.com /embed/ URL, or returns
  // null for anything that isn't a genuine YouTube link.
  let videoTrailer = event.video_trailer;
  if (!videoTrailer && event.tour_id && toursLookup[event.tour_id]) {
    videoTrailer = toursLookup[event.tour_id].video_trailer;
  }
  const videoEmbedUrl = getYouTubeEmbedUrl(videoTrailer);

  return {
    hasDescription: Boolean(description?.trim()),
    hasFlyers: flyers.length > 0,
    hasVideo: Boolean(videoEmbedUrl),
    description,
    flyers,
    videoEmbedUrl,
  };
}

function createExpandableSection(event) {
  const {
    hasDescription,
    hasFlyers,
    hasVideo,
    description,
    flyers,
    videoEmbedUrl,
  } = getExpandableContent(event);

  // Check if performer has a bio
  const performer_id = event.performer_id;
  const hasBio = performer_id && performersLookup[performer_id]?.bio;

  // Return null if no expandable content at all
  if (!hasDescription && !hasFlyers && !hasBio && !hasVideo) {
    return null;
  }

  const container = document.createElement("div");

  // Create unique IDs for this event's expandables
  const bioExpandableId = `event-bio-${Math.random().toString(36).substr(2, 9)}`;
  const infoExpandableId = `event-info-${Math.random().toString(36).substr(2, 9)}`;
  const flyersExpandableId = `event-flyers-${Math.random().toString(36).substr(2, 9)}`;
  const videoExpandableId = `event-video-${Math.random().toString(36).substr(2, 9)}`;

  // Helper function to toggle expandables (close others)
  const toggleExpandable = (targetId) => {
    const bioDiv = document.getElementById(bioExpandableId);
    const infoDiv = document.getElementById(infoExpandableId);
    const flyersDiv = document.getElementById(flyersExpandableId);
    const videoDiv = document.getElementById(videoExpandableId);

    if (targetId === bioExpandableId) {
      const isCurrentlyOpen = bioDiv.style.display === "block";
      bioDiv.style.display = isCurrentlyOpen ? "none" : "block";
      if (infoDiv) infoDiv.style.display = "none";
      if (flyersDiv) flyersDiv.style.display = "none";
      if (videoDiv) {
        videoDiv.style.display = "none";
        const frame = videoDiv.querySelector("iframe");
        if (frame) frame.src = "";
      }
    } else if (targetId === infoExpandableId) {
      const isCurrentlyOpen = infoDiv.style.display === "block";
      infoDiv.style.display = isCurrentlyOpen ? "none" : "block";
      if (bioDiv) bioDiv.style.display = "none";
      if (flyersDiv) flyersDiv.style.display = "none";
      if (videoDiv) {
        videoDiv.style.display = "none";
        const frame = videoDiv.querySelector("iframe");
        if (frame) frame.src = "";
      }
    } else if (targetId === flyersExpandableId) {
      const isCurrentlyOpen = flyersDiv.style.display === "block";
      flyersDiv.style.display = isCurrentlyOpen ? "none" : "block";
      if (bioDiv) bioDiv.style.display = "none";
      if (infoDiv) infoDiv.style.display = "none";
      if (videoDiv) {
        videoDiv.style.display = "none";
        const frame = videoDiv.querySelector("iframe");
        if (frame) frame.src = "";
      }
    } else if (targetId === videoExpandableId) {
      const isCurrentlyOpen = videoDiv.style.display === "block";
      // Stop playback when the video tab is hidden — both when explicitly
      // collapsed and when another tab steals focus, by clearing the
      // iframe src whenever we transition to "closed".
      videoDiv.style.display = isCurrentlyOpen ? "none" : "block";
      const frame = videoDiv.querySelector("iframe");
      if (frame) frame.src = isCurrentlyOpen ? "" : videoEmbedUrl;
      if (bioDiv) bioDiv.style.display = "none";
      if (infoDiv) infoDiv.style.display = "none";
      if (flyersDiv) flyersDiv.style.display = "none";
    }
  };

  // Create button container
  const buttonContainer = document.createElement("div");
  buttonContainer.className = "expand-button-row";

  // More info button (only if description exists)
  if (hasDescription) {
    const expandBtn = document.createElement("div");
    expandBtn.className = "event-expand-btn";
    expandBtn.textContent = "More info...";
    expandBtn.onclick = (e) => {
      e.stopPropagation();
      toggleExpandable(infoExpandableId);
    };
    buttonContainer.appendChild(expandBtn);
  }

  // Flyer(s) button (only if flyers exist)
  if (hasFlyers) {
    const flyersBtn = document.createElement("div");
    flyersBtn.className = "event-expand-btn";
    flyersBtn.textContent = flyers.length > 1 ? "Flyers" : "Flyer";
    flyersBtn.onclick = (e) => {
      e.stopPropagation();
      toggleExpandable(flyersExpandableId);
    };
    buttonContainer.appendChild(flyersBtn);
  }

  // Video button (only if a valid trailer URL was resolved)
  if (hasVideo) {
    const videoBtn = document.createElement("div");
    videoBtn.className = "event-expand-btn";
    videoBtn.textContent = "Video";
    videoBtn.onclick = (e) => {
      e.stopPropagation();
      toggleExpandable(videoExpandableId);
    };
    buttonContainer.appendChild(videoBtn);
  }

  // Bio button (if bio exists)
  if (hasBio) {
    const bioBtn = document.createElement("div");
    bioBtn.className = "event-expand-btn";
    bioBtn.textContent = "Bio";
    bioBtn.onclick = (e) => {
      e.stopPropagation();
      toggleExpandable(bioExpandableId);
    };
    buttonContainer.appendChild(bioBtn);
  }

  container.appendChild(buttonContainer);

  // Create bio expandable content
  if (hasBio) {
    const bioExpandableDiv = document.createElement("div");
    bioExpandableDiv.className = "event-expandable";
    bioExpandableDiv.id = bioExpandableId;
    bioExpandableDiv.style.display = "none";

    const bioDiv = document.createElement("div");
    bioDiv.className = "event-description";

    const bio = performersLookup[performer_id].bio;
    appendParagraphs(bioDiv, bio);

    bioExpandableDiv.appendChild(bioDiv);
    container.appendChild(bioExpandableDiv);
  }

  // Create info expandable content (description only)
  if (hasDescription) {
    const expandableDiv = document.createElement("div");
    expandableDiv.className = "event-expandable";
    expandableDiv.id = infoExpandableId;
    expandableDiv.style.display = "none";

    const descDiv = document.createElement("div");
    descDiv.className = "event-description";

    appendParagraphs(descDiv, description);

    expandableDiv.appendChild(descDiv);
    container.appendChild(expandableDiv);
  }

  // Create flyers expandable content (flyers only)
  if (hasFlyers) {
    const flyersExpandableDiv = document.createElement("div");
    flyersExpandableDiv.className = "event-expandable";
    flyersExpandableDiv.id = flyersExpandableId;
    flyersExpandableDiv.style.display = "none";

    flyers.forEach((flyer, index) => {
      if (flyer.path) {
        const img = document.createElement("img");
        img.alt = `${event.name} ${flyer.altSuffix}`;
        const flyerPath = flyer.path.replace(/[^a-zA-Z0-9._-]/g, "");
        img.src = `${flyer.basePath}${flyerPath}`;
        img.className = "event-flyer-image";
        if (index > 0) {
          img.classList.add("event-flyer-subsequent");
        }
        flyersExpandableDiv.appendChild(img);
      }
    });

    container.appendChild(flyersExpandableDiv);
  }

  // Create video expandable content (lazy: iframe src is only set when
  // opened, via toggleExpandable above, and cleared when closed so the
  // video actually stops rather than continuing to play off-screen)
  if (hasVideo) {
    const videoExpandableDiv = document.createElement("div");
    videoExpandableDiv.className = "event-expandable";
    videoExpandableDiv.id = videoExpandableId;
    videoExpandableDiv.style.display = "none";

    const { wrapper } = createVideoTrailerEmbed(`${event.name} trailer`);
    // src intentionally left unset here; toggleExpandable() sets it to
    // videoEmbedUrl when this tab is opened.

    videoExpandableDiv.appendChild(wrapper);
    container.appendChild(videoExpandableDiv);
  }

  return container;
}

function createFestivalElement(fest) {
  const div = document.createElement("div");
  // CSS class "festival" drives styling; no "special" class so filter logic stays clean
  div.className = "event festival";
  if (fest.primary_type === "music") div.classList.add("festival-music");
  div.setAttribute("data-event-id", `festival-${fest.festival_id}`);

  if (fest.coords?.lat && fest.coords?.lon) {
    div.onclick = () => zoomToEvent(fest.coords.lat, fest.coords.lon);
  }

  // --- Name line + badge + icons ---
  const nameDiv = document.createElement("div");
  nameDiv.className = "event-name";

  const nameText = document.createTextNode(fest.name);
  nameDiv.appendChild(nameText);

  const badge = document.createElement("span");
  badge.className = "event-badge festival-badge";
  badge.textContent = "🎪 Festival";
  nameDiv.appendChild(badge);

  // Website / facebook icons
  const icons = document.createElement("span");
  if (fest.website) createIcon(icons, "website", fest.website);
  if (fest.facebook)
    createIcon(icons, "facebook", normaliseFacebookUrl(fest.facebook));
  nameDiv.appendChild(icons);
  div.appendChild(nameDiv);

  // --- Performers ---
  if (fest.performer) {
    const perfDiv = document.createElement("div");
    perfDiv.className = "event-performer festival-performers";
    perfDiv.textContent = fest.performer;
    div.appendChild(perfDiv);
  }

  // --- Venue ---
  if (fest.location) {
    div.appendChild(createLocationSection(fest));
  }

  // --- Date range ---
  const dateDiv = document.createElement("div");
  dateDiv.className = "event-date festival-date-range";
  const s = fest.start_date;
  const e = fest.end_date;
  const sameMonth =
    s.getMonth() === e.getMonth() && s.getFullYear() === e.getFullYear();
  const dayCount = Math.round((e - s) / 86400000) + 1;
  const rangeStr = sameMonth
    ? `${s.getDate()}–${e.getDate()} ${MONTHS_SHORT[e.getMonth()]} ${e.getFullYear()}`
    : `${s.getDate()} ${MONTHS_SHORT[s.getMonth()]} – ${e.getDate()} ${MONTHS_SHORT[e.getMonth()]} ${e.getFullYear()}`;
  dateDiv.appendChild(document.createTextNode(rangeStr));
  const daySpan = document.createElement("span");
  daySpan.className = "festival-day-count";
  daySpan.textContent = ` · ${dayCount} day${dayCount !== 1 ? "s" : ""}`;
  dateDiv.appendChild(daySpan);
  if (fest.stage_count > 0) {
    const stageSpan = document.createElement("span");
    stageSpan.className = "festival-day-count";
    stageSpan.textContent = ` · ${fest.stage_count} stage${fest.stage_count !== 1 ? "s" : ""}`;
    dateDiv.appendChild(stageSpan);
  }
  div.appendChild(dateDiv);

  // --- Tickets + programme link ---
  const ticketDiv = document.createElement("div");
  ticketDiv.className = "event-tickets";

  if (fest.ticket_url) {
    const safeUrl = sanitizeUrl(fest.ticket_url);
    if (safeUrl) {
      const a = document.createElement("a");
      a.href = safeUrl;
      a.target = "_blank";
      a.textContent = "🎟 Tickets";
      a.onclick = (ev) => ev.stopPropagation();
      ticketDiv.appendChild(a);
      const sep = document.createElement("span");
      sep.className = "separator";
      sep.textContent = "·";
      ticketDiv.appendChild(sep);
    }
  }

  const progLink = document.createElement("a");
  progLink.href = `festival.html?festival=${fest.festival_id}`;
  progLink.className = "festival-programme-link";
  progLink.textContent = fest.schedule_populated
    ? "📋 Full programme →"
    : "📋 Programme TBA →";
  progLink.onclick = (ev) => ev.stopPropagation();
  ticketDiv.appendChild(progLink);
  div.appendChild(ticketDiv);

  return div;
}

// hiddenByMap: how many located events are being left out because they're
// outside the current map area. Only updateMapView() passes a non-zero
// value; every other caller renders the full list for the date range, so
// the default of 0 clears the "map zoomed in" notice.
function renderEventsList(eventsToShow, hiddenByMap = 0) {
  const eventsList = document.getElementById("eventsList");
  updateMapFilterNotice(hiddenByMap);

  if (eventsToShow.length === 0) {
    eventsList.innerHTML =
      '<div class="no-events">No events in this view</div>';
    return;
  }

  console.log(`Rendering ${eventsToShow.length} events`);
  eventsList.innerHTML = "";

  eventsToShow.forEach((event) => {
    const el = event.isFestival
      ? createFestivalElement(event)
      : createEventElement(event);
    eventsList.appendChild(el);
  });

  filterEvents();
}

function zoomToEvent(lat, lon) {
  if (map && lat && lon) {
    map.setView([lat, lon], 13);
  }
}

function highlightEvent(eventData) {
  // Must match the escaping used when the id was written onto the DOM
  // element (see the eventDiv.setAttribute("data-event-id", ...) call
  // above) — using the raw, unescaped name here meant this lookup
  // silently failed for any event name containing &, ", or ' (83 current
  // records do), since escapeHtml("&") !== "&". Map-marker clicks for
  // those events looked like nothing happened.
  const eventId = `${escapeHtml(eventData.name)}-${eventData.date.getTime()}`;
  document
    .querySelectorAll(".event")
    .forEach((el) => el.classList.remove("highlighted"));
  const eventEl = document.querySelector(`[data-event-id="${eventId}"]`);
  if (eventEl) {
    eventEl.classList.add("highlighted");
    eventEl.scrollIntoView({ behavior: "smooth", block: "center" });
  }
}

// formatDate() — defined in shared_utils.js
// formatDateForInput() — defined in shared_utils.js

function shouldShowEvent(eventData, filters) {
  const { storyclubsOn, specialOn } = filters;

  // Story walks are excluded from the legacy storyclub/special shortcuts
  // below — isSpecial/isStoryclub are still set on a walk's eventData
  // (createEventData() sets them from the underlying eventType string
  // independently of isStoryWalk), so without this guard a walk would
  // incorrectly show up whenever "Special"/"Storyclub" is toggled on,
  // regardless of the dedicated story-walk filter. A walk's visibility is
  // governed ONLY by EVENT_TYPE_FILTERS below (see the isStoryWalk entry).
  if (eventData.isStoryWalk) {
    return EVENT_TYPE_FILTERS.some(
      ({ flag, param }) => filters[param] && eventData[flag],
    );
  }

  if (eventData.isFestival && specialOn) return true;
  if (storyclubsOn && eventData.isStoryclub) return true;
  if (specialOn && eventData.isSpecial) return true;

  return EVENT_TYPE_FILTERS.some(
    ({ flag, param }) => filters[param] && eventData[flag],
  );
}

function filterEvents() {
  if (!suppressFilterPrefsSave) writeStoredFilterPrefs();

  const searchTerm = document.getElementById("searchInput").value.toLowerCase();
  const hideCancelled = document.getElementById("hideCancelled").checked;
  const hideSoldOut = document.getElementById("hideSoldOutEvents").checked;
  const hidePastEl = document.getElementById("hidePastEvents");
  const hidePast = hidePastEl ? hidePastEl.checked : false;
  const today = getTodayMidnight();
  const filters = {
    storyclubsOn: document.getElementById("storyclubsOn").checked,
    specialOn: document.getElementById("specialOn").checked,
  };
  EVENT_TYPE_FILTERS.forEach(({ id, param }) => {
    filters[param] = document.getElementById(id).checked;
  });

  // Filter event list items
  document.querySelectorAll(".event").forEach((event) => {
    const isStoryclub = event.classList.contains("storyclub");
    const isSpecial = event.classList.contains("special");
    const isFestival = event.classList.contains("festival");
    const isCancelled = event.classList.contains("event-cancelled");
    const isSoldOut = event.classList.contains("event-soldout");

    const eventData = { isStoryclub, isSpecial, isFestival };
    EVENT_TYPE_FILTERS.forEach(({ flag }) => {
      eventData[flag] = event.classList.contains(eventTypeFilterClass(flag));
    });
    let visible = shouldShowEvent(eventData, filters);

    if (visible && hideCancelled && isCancelled) {
      visible = false;
    }

    if (visible && hideSoldOut && isSoldOut) {
      visible = false;
    }

    // Hide-past filter: look up the matching allEventsData entry by data-event-id
    if (visible && hidePast) {
      const eventId = event.getAttribute("data-event-id");
      const matched = allEventsData.find(
        (e) => `${escapeHtml(e.name)}-${e.date.getTime()}` === eventId,
      );
      if (matched && matched.date < today) {
        visible = false;
      }
    }

    if (visible && searchTerm) {
      visible = event.textContent.toLowerCase().includes(searchTerm);
    }

    event.classList.toggle("hidden", !visible);
  });

  // Filter map markers
  markers.forEach((marker) => {
    let visible = shouldShowEvent(marker.eventData, filters);

    if (visible && hideCancelled && marker.eventData.isCancelled) {
      visible = false;
    }

    if (visible && hideSoldOut && marker.eventData.isSoldOut) {
      visible = false;
    }

    const isPastMarker = marker.eventData.date < today;

    if (visible && hidePast && isPastMarker) {
      visible = false;
    }

    if (visible && searchTerm) {
      const searchableText =
        `${marker.eventData.name} ${marker.eventData.location} ${marker.eventData.performer || ""}`.toLowerCase();
      visible = searchableText.includes(searchTerm);
    }

    if (visible) {
      // Past events that aren't hidden are shown dimmed on the map too,
      // matching the greyed-out treatment their list card gets.
      if (isPastMarker) {
        marker.setStyle({ opacity: 0.5, fillOpacity: 0.35 });
      } else {
        marker.setStyle({ opacity: 1, fillOpacity: 0.8 });
      }
    } else {
      marker.setStyle({ opacity: 0, fillOpacity: 0 });
    }
  });

  const visibleCount = document.querySelectorAll(".event:not(.hidden)").length;
  console.log(`Visible events after filtering: ${visibleCount}`);
}

function clearActiveButtons() {
  document
    .querySelectorAll(".button-group button")
    .forEach((btn) => btn.classList.remove("active"));
}

/**
 * Read the current date inputs and return a resolved { startDate, endDate }
 * pair, using end-of-start's-week as the endDate fallback.
 * Returns null if startDate input is empty.
 */
function getActiveDateRange() {
  const startInput = document.getElementById("startDate").value;
  const endInput = document.getElementById("endDate").value;
  if (!startInput) return null;
  // A half-typed or out-of-range date (see isUsableDate) is treated as "not
  // set" rather than expanded into a huge, page-freezing range.
  if (!parseIsoDateInput(startInput)) return null;
  if (endInput && !parseIsoDateInput(endInput)) return null;

  const startDate = new Date(startInput);
  const endDate = endInput
    ? new Date(endInput)
    : getWeekEnd(getWeekStart(startDate));
  return { startDate, endDate };
}

// ── Date-input sanity checks ────────────────────────────────────────────
// <input type="date"> fires "change" as soon as day/month/year are all
// filled, so typing a new year digit by digit passes through real-but-absurd
// dates (0002, 0020, 0202 …) before reaching 2026. Acting on those used to
// reset the other date and ask displayEvents() to expand ~2000 years of
// recurring events, freezing the page. Only dates inside this window are
// ever acted on; anything else is ignored until the typing settles.
const DATE_INPUT_MIN_YEAR = 2000;
const DATE_INPUT_MAX_YEARS_AHEAD = 10;

/** Is `d` a valid Date with a year inside the supported window? */
function isUsableDate(d) {
  if (!(d instanceof Date) || isNaN(d)) return false;
  const y = d.getFullYear();
  return (
    y >= DATE_INPUT_MIN_YEAR &&
    y <= new Date().getFullYear() + DATE_INPUT_MAX_YEARS_AHEAD
  );
}

/**
 * Strictly parse a date input's "YYYY-MM-DD" value to a local-midnight Date.
 * Returns null for empty, malformed (e.g. a 5-digit year) or out-of-window
 * values.
 */
function parseIsoDateInput(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str || "");
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  // Reject rolled-over days (31 Feb etc.) as well as out-of-window years.
  if (d.getMonth() !== Number(m[2]) - 1 || d.getDate() !== Number(m[3])) {
    return null;
  }
  return isUsableDate(d) ? d : null;
}

function clearSearch() {
  document.getElementById("searchInput").value = "";
  const range = getActiveDateRange();
  if (range) {
    displayEvents(range.startDate, range.endDate);
    clearActiveButtons();
  } else {
    filterEvents();
  }
}

/**
 * Search recurring events (storyclubs, folk nights, Irish sessions) for
 * searchAllUpcoming(). Finds the first upcoming occurrence of any event
 * whose name/location/club matches searchTerm, then adds it to allEventsData.
 *
 * Note: the resolveEventVenue() call that previously appeared inline here
 * was dead code — createEventData() calls it internally and the
 * destructured variables were never used.
 *
 * @param {object[]} list       - Array of recurring event objects.
 * @param {string}   eventType  - e.g. "storyclub", "folk", "session".
 * @param {string}   searchTerm - Lower-cased search string.
 * @param {Date}     today      - Range start.
 * @param {Date}     futureDate - Range end.
 */
async function searchRecurringEvents(
  list,
  eventType,
  searchTerm,
  today,
  futureDate,
) {
  for (const event of list || []) {
    const searchableText = buildRecurringEventSearchText(event);
    if (searchableText.includes(searchTerm)) {
      const dates = parseSchedule(event.schedule, today, futureDate).filter(
        (d) => clubIsActiveOn(event, d),
      );
      if (dates.length > 0) {
        const date = dates[0];
        const eventData = createEventData(event, date, eventType);
        // Match feature_slots for this specific date (same logic as processRecurringEvents)
        if (eventData.feature_slots && eventData.feature_slots.length > 0) {
          const dd = String(date.getDate()).padStart(2, "0");
          const mm = String(date.getMonth() + 1).padStart(2, "0");
          const yyyy = date.getFullYear();
          const dateStr = `${dd}/${mm}/${yyyy}`;
          const slot = eventData.feature_slots.find((s) => s[0] === dateStr);
          if (slot && slot[1]) {
            const { id: guestId, record: guestRecord } =
              resolvePerformerDisplay(slot[1], performersLookup);
            if (guestRecord) {
              eventData.featured_guest = {
                id: guestId,
                name: guestRecord.name,
                url: guestRecord.url || null,
              };
            }
          }
        }
        allEventsData.push(eventData);
        await addMarkerForEvent(eventData);
      }
    }
  }
}

async function searchAllUpcoming() {
  const searchTerm = document
    .getElementById("searchInput")
    .value.toLowerCase()
    .trim();

  if (!searchTerm) {
    alert("Please enter a search term first");
    return;
  }

  if (!eventsData) {
    console.error("Events data not loaded");
    return;
  }

  // getTodayMidnight() defined in shared_utils.js
  const today = getTodayMidnight();

  // Search 2 years into the future
  const futureDate = new Date(today);
  futureDate.setFullYear(futureDate.getFullYear() + 2);

  // Clear the list and markers
  allEventsData = [];
  markers = map ? clearMarkers(map, markers) : [];

  // The checkboxes will filter visibility after loading

  // Search recurring events by type
  await searchRecurringEvents(
    eventsData.clubs,
    "storyclub",
    searchTerm,
    today,
    futureDate,
  );
  await searchRecurringEvents(
    eventsData.folkNights,
    "folk",
    searchTerm,
    today,
    futureDate,
  );
  await searchRecurringEvents(
    eventsData.irishSessions,
    "session",
    searchTerm,
    today,
    futureDate,
  );

  // Search flat one-off events (special/music/poetry — see FLAT_EVENT_SOURCES)
  for (const { dataKey, type } of FLAT_EVENT_SOURCES) {
    for (const event of eventsData[dataKey] || []) {
      const hasDatetimes =
        Array.isArray(event.datetimes) && event.datetimes.length > 0;
      if (!hasDatetimes && !event.date) continue;

      if (buildEventSearchText(event).includes(searchTerm)) {
        const expanded = expandDatetimes(event);
        for (const { flatEvent, date: eventDate } of expanded) {
          if (!eventDate) continue;
          if (eventDate >= today && eventDate <= futureDate) {
            const eventData = createEventData(flatEvent, eventDate, type);
            // See the matching comment in processSpecialEvents() above.
            eventData.eventId = flatEvent.eventId || null;
            eventData.hasEventPage = !!flatEvent.date;
            allEventsData.push(eventData);
            await addMarkerForEvent(eventData);
          }
        }
      }
    }
  }

  // Search tour events (any TOUR_TYPE_FLAGS type — music/poetry/special)
  const tours = eventsData.tours || {};
  for (const tourKey in tours) {
    const tour = tours[tourKey];

    const eventType = getTourEventType(tour);
    if (!eventType) continue;

    for (const tourDate of tour.tour_dates || []) {
      if (!tourDate.date) continue;
      if (buildTourSearchText(tour, tourDate).includes(searchTerm)) {
        const expanded = expandDatetimes(tourDate);
        for (const { flatEvent: flatTourDate, date: eventDate } of expanded) {
          if (!eventDate || eventDate < today || eventDate > futureDate)
            continue;
          const mergedEvent = buildTourMergedEvent(tour, tourKey, flatTourDate);
          const eventData = createEventData(mergedEvent, eventDate, eventType);
          allEventsData.push(eventData);
          await addMarkerForEvent(eventData);
        }
      }
    }
  }

  const repertoireShows = eventsData.repertoire_shows || {};
  for (const showKey in repertoireShows) {
    const show = repertoireShows[showKey];
    const eventType = getRepertoireShowEventType(show);

    for (const showDate of show.show_dates || []) {
      if (!showDate.date) continue;
      if (buildShowSearchText(show, showDate).includes(searchTerm)) {
        const expanded = expandDatetimes(showDate);
        for (const { flatEvent: flatShowDate, date: eventDate } of expanded) {
          if (!eventDate || eventDate < today || eventDate > futureDate)
            continue;
          const mergedEvent = buildShowMergedEvent(show, showKey, flatShowDate);
          const eventData = createEventData(mergedEvent, eventDate, eventType);
          allEventsData.push(eventData);
          await addMarkerForEvent(eventData);
        }
      }
    }
  }

  // Search festivals
  const festivals = eventsData.festivals || {};
  for (const [festKey, fest] of Object.entries(festivals)) {
    const festStart = parseDateString(fest.start_date);
    const festEnd = parseDateString(fest.end_date);
    if (!festStart || !festEnd) continue;
    if (festStart > futureDate || festEnd < today) continue;

    // Build searchable text from name, performers, venue, and schedule items
    // (so searching for an act appearing only in the programme still surfaces
    // the festival card, e.g. searching "Hugh Lupton" finds EASF 2026).
    const venue = venuesLookup[fest.venue_id] || {};
    const performerNames = (fest.performers || [])
      .map((p) => performersLookup[p.performer_id]?.name || "")
      .join(" ");
    const scheduleText = (fest.schedule || [])
      .map(
        (item) => `${item.name || item.showname || ""} ${item.performer || ""}`,
      )
      .join(" ");
    const festSearchText =
      `${fest.name} ${fest.short_name || ""} ${performerNames} ${venue.name || ""} ${venue.full_address || ""} ${scheduleText}`.toLowerCase();

    if (festSearchText.includes(searchTerm)) {
      const festData = buildFestivalData(
        festKey,
        fest,
        venue,
        festStart,
        festEnd,
      );
      allEventsData.push(festData);
      await addMarkerForEvent(festData);
    }
  }

  mergeDuplicateTourDates();
  allEventsData.sort((a, b) => a.date - b.date);

  // Update the date inputs to reflect the search range
  updateDateInputs(today, futureDate);

  // Clear any active week button
  clearActiveButtons();

  renderEventsList(allEventsData);
  fitMapToEvents();

  if (allEventsData.length === 0) {
    const eventsList = document.getElementById("eventsList");
    eventsList.innerHTML = `<div class="no-events">No upcoming events found matching "${escapeHtml(searchTerm)}"</div>`;
  }
}

function getWeekStart(date) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);

  const day = d.getDay();
  const diff = d.getDate() - day + (day === 0 ? -6 : 1);

  d.setDate(diff);
  return d;
}

function getWeekEnd(weekStart) {
  const end = new Date(weekStart);
  end.setDate(end.getDate() + 6);
  end.setHours(23, 59, 59, 999);
  return end;
}

function setActiveMode(mode) {
  clearActiveButtons();
  if (mode === "thisWeek")
    document.getElementById("thisWeekBtn").classList.add("active");
  else if (mode === "nextWeek1")
    document.getElementById("nextWeekBtn").classList.add("active");
  else if (mode === "nextWeek2")
    document.getElementById("afterThatWeekBtn").classList.add("active");
  else if (mode === "nextWeek3")
    document.getElementById("andAnotherWeekBtn").classList.add("active");
  else if (mode === "lastWeek1")
    document.getElementById("lastWeekBtn").classList.add("active");
}

function updateDateInputs(startDate, endDate) {
  clearTimeout(pendingDateChangeTimer); // a pending typed change is now stale
  pendingDateChange = null;
  // formatDateForInput() defined in shared_utils.js
  document.getElementById("startDate").value = formatDateForInput(startDate);
  document.getElementById("endDate").value = formatDateForInput(endDate);
}

function showThisWeek() {
  const today = new Date();
  const weekStart = getWeekStart(today);
  const weekEnd = getWeekEnd(weekStart);
  updateDateInputs(weekStart, weekEnd);
  const rendered = displayEvents(weekStart, weekEnd);
  setActiveMode("thisWeek");
  // Returned so init can wait for the first render (callers that ignore it
  // behave exactly as before).
  return rendered;
}

function showWeek(weeksAhead = 1) {
  const today = new Date();
  const thisWeekStart = getWeekStart(today);
  const targetWeekStart = new Date(thisWeekStart);
  targetWeekStart.setDate(targetWeekStart.getDate() + 7 * weeksAhead);
  const targetWeekEnd = getWeekEnd(targetWeekStart);
  updateDateInputs(targetWeekStart, targetWeekEnd);
  // "Last Week" (weeksAhead < 0) shows events that are, by definition, all
  // in the past — leaving "Hide past events" checked would hide the
  // entire view. filterEvents() (called at the end of displayEvents() ->
  // renderEventsList()) reads this checkbox's live DOM state, so setting
  // it here before displayEvents() runs is enough; no separate re-filter
  // call needed.
  if (weeksAhead < 0) {
    const hidePastEl = document.getElementById("hidePastEvents");
    if (hidePastEl) hidePastEl.checked = false;
  }
  displayEvents(targetWeekStart, targetWeekEnd);
  setActiveMode(
    weeksAhead > 0
      ? `nextWeek${weeksAhead}`
      : `lastWeek${Math.abs(weeksAhead)}`,
  );
}

function showDateRange(clearActiveButton = true) {
  const range = getActiveDateRange();
  if (!range) {
    const hasValue =
      document.getElementById("startDate").value ||
      document.getElementById("endDate").value;
    alert(
      hasValue
        ? `Please enter valid dates (years ${DATE_INPUT_MIN_YEAR}–${new Date().getFullYear() + DATE_INPUT_MAX_YEARS_AHEAD})`
        : "Please select at least a start date",
    );
    return;
  }
  displayEvents(range.startDate, range.endDate);
  if (clearActiveButton) {
    clearActiveButtons();
  }
}

// formatDateForInput() — defined in shared_utils.js
/**
 * Parse the current start/end date inputs into Date objects.
 * Returns { startDate, endDate } — endDate is null if the field is empty.
 */
function parseDateInputs() {
  const startInput = document.getElementById("startDate").value;
  const endInput = document.getElementById("endDate").value;
  if (!startInput) return null;

  // Either field holding a half-typed / out-of-range date (e.g. year 0002
  // mid-typing) => null, so the change handlers do nothing at all: no reset
  // of the other field and no re-render. See isUsableDate().
  const startDate = parseIsoDateInput(startInput);
  if (!startDate) return null;
  let endDate = null;
  if (endInput) {
    endDate = parseIsoDateInput(endInput);
    if (!endDate) return null;
  }
  return { startDate, endDate };
}

function applyStartDateChange() {
  const parsed = parseDateInputs();
  if (!parsed) return;
  const { startDate, endDate } = parsed;

  if (endDate && startDate > endDate) {
    document.getElementById("endDate").value = formatDateForInput(
      getWeekEnd(getWeekStart(startDate)),
    );
  }
  showDateRange(true);
}

function applyEndDateChange() {
  const parsed = parseDateInputs();
  if (!parsed) return;
  const { startDate, endDate } = parsed;

  if (endDate && endDate < startDate) {
    document.getElementById("startDate").value = formatDateForInput(
      getWeekStart(endDate),
    );
  }
  showDateRange(true);
}

// ── Debounced date-input handling ───────────────────────────────────────
// A date input fires "change" the moment day+month+year are all filled, so
// retyping the end MONTH from 08 to 11 passes through 01 (a complete, valid,
// but unintended date) on the way. Acting on each step could reset the other
// date or re-render for a value that was never meant. So changes are only
// applied once the field has been quiet for a moment — or immediately when
// focus leaves the field or Enter is pressed. (Calendar-picker picks are
// applied after the same short pause.)
const DATE_CHANGE_DEBOUNCE_MS = 900;
let pendingDateChange = null;
let pendingDateChangeTimer = null;

function scheduleDateChange(applyFn) {
  clearTimeout(pendingDateChangeTimer);
  pendingDateChange = applyFn;
  pendingDateChangeTimer = setTimeout(flushDateChange, DATE_CHANGE_DEBOUNCE_MS);
}

function flushDateChange() {
  clearTimeout(pendingDateChangeTimer);
  const fn = pendingDateChange;
  pendingDateChange = null;
  if (fn) fn();
}

function handleStartDateChange() {
  scheduleDateChange(applyStartDateChange);
}

function handleEndDateChange() {
  scheduleDateChange(applyEndDateChange);
}

["startDate", "endDate"].forEach((id) => {
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener("blur", flushDateChange);
  el.addEventListener("keydown", (e) => {
    if (e.key === "Enter") flushDateChange();
  });
});

/**
 * Default values mirror the fallbacks getEventURLParams() applies when a
 * param is absent from the URL. Keeping them in one place lets
 * generateShareableURL() know which values are safe to omit.
 */
const EVENT_FILTER_DEFAULTS = {
  storyclubs: true,
  special: true,
  hidecancelled: true,
  hidepast: false,
  hidesoldout: false,
};
EVENT_TYPE_FILTERS.forEach(({ param, default: def }) => {
  EVENT_FILTER_DEFAULTS[param] = def;
});

function generateShareableURL(startDate, endDate) {
  const params = new URLSearchParams();

  const searchTerm = document.getElementById("searchInput").value.trim();

  if (searchTerm) {
    // A search always re-runs against "today → +2 years" regardless of the
    // current date-range inputs, so there's nothing to gain by encoding
    // start/end here — they'd just be redundant, unused noise.
    params.set("q", searchTerm);
  } else {
    // formatDateForInput() defined in shared_utils.js
    params.set("start", formatDateForInput(startDate));
    params.set("end", formatDateForInput(endDate));
  }

  // Only encode filter checkboxes that differ from their defaults, so a
  // link that just shows "the defaults with a wider date range" (say) stays
  // short instead of spelling out every toggle.
  const hidePastEl = document.getElementById("hidePastEvents");
  const currentFilters = {
    storyclubs: document.getElementById("storyclubsOn").checked,
    special: document.getElementById("specialOn").checked,
    hidecancelled: document.getElementById("hideCancelled").checked,
    hidepast: !!(hidePastEl && hidePastEl.checked),
    hidesoldout: document.getElementById("hideSoldOutEvents").checked,
  };
  EVENT_TYPE_FILTERS.forEach(({ id, param }) => {
    currentFilters[param] = document.getElementById(id).checked;
  });
  Object.entries(currentFilters).forEach(([key, value]) => {
    if (value !== EVENT_FILTER_DEFAULTS[key]) {
      params.set(key, value ? "1" : "0");
    }
  });

  // The map view is only worth sharing if the person has deliberately pinned
  // it, or has explicitly ticked "Include map view in link" — otherwise the
  // page auto-fits the map to whatever's displayed, so lat/lng/zoom would
  // just be dead weight in the URL.
  const pinned = document.getElementById("pinMapView").checked;
  const includeMap = !!document.getElementById("includeMapInLink")?.checked;
  if (pinned) params.set("pinmap", "1");
  if (pinned || includeMap) {
    if (map) {
      const center = map.getCenter();
      params.set("lat", center.lat.toFixed(5));
      params.set("lng", center.lng.toFixed(5));
      params.set("zoom", map.getZoom());
    } else if (pinnedMapView) {
      // Map hasn't loaded yet, but a view was supplied by an incoming link.
      const c = pinnedMapView.center;
      const cLat = Array.isArray(c) ? c[0] : c.lat;
      const cLng = Array.isArray(c) ? c[1] : c.lng;
      params.set("lat", Number(cLat).toFixed(5));
      params.set("lng", Number(cLng).toFixed(5));
      params.set("zoom", pinnedMapView.zoom);
    }
  }

  return `${window.location.origin}${window.location.pathname}?${params.toString()}`;
}

async function copyShareableLink() {
  const range = getActiveDateRange();
  if (!range) {
    alert("Please select a date range first");
    return;
  }

  const shareableURL = generateShareableURL(range.startDate, range.endDate);

  try {
    await navigator.clipboard.writeText(shareableURL);
    const feedback = document.getElementById("copyFeedback");
    feedback.style.display = "inline";
    setTimeout(() => {
      feedback.style.display = "none";
    }, 2000);
  } catch (err) {
    // Fallback for older browsers
    const tempInput = document.createElement("input");
    tempInput.value = shareableURL;
    document.body.appendChild(tempInput);
    tempInput.select();
    document.execCommand("copy");
    document.body.removeChild(tempInput);

    const feedback = document.getElementById("copyFeedback");
    feedback.style.display = "inline";
    setTimeout(() => {
      feedback.style.display = "none";
    }, 2000);
  }
}

function getEventURLParams() {
  const params = new URLSearchParams(window.location.search);
  const start = params.get("start");
  const end = params.get("end");
  const q = params.get("q");

  // Nothing usable in the URL — caller falls back to the default view.
  if (!start && !q) return null;

  // generateShareableURL() omits any filter that matches its default, so a
  // param that is ABSENT means "use the default" — not "off". Only a
  // param that is present is read literally ("1" = on, anything else = off).
  const readFilter = (name, defaultValue) =>
    params.has(name) ? params.get(name) === "1" : defaultValue;

  const storyclubs = readFilter("storyclubs", EVENT_FILTER_DEFAULTS.storyclubs);
  const special = readFilter("special", EVENT_FILTER_DEFAULTS.special);
  const typeParams = {};
  EVENT_TYPE_FILTERS.forEach(({ param, default: def }) => {
    typeParams[param] = readFilter(param, def);
  });
  const pinmap = params.get("pinmap") === "1";
  // hidecancelled defaults to true (checked) when absent from URL
  const hidecancelledParam = params.get("hidecancelled");
  const hidecancelled =
    hidecancelledParam === null ? true : hidecancelledParam === "1";
  const hidepastParam = params.get("hidepast");
  const hidepast = hidepastParam === "1";
  const hidesoldout = params.get("hidesoldout") === "1";
  // No fallback defaults: "absent from the link" must be distinguishable from
  // "present", so a link without a map view doesn't pin a made-up one.
  const zoom = parseInt(params.get("zoom"), 10);
  const lat = parseFloat(params.get("lat"));
  const lng = parseFloat(params.get("lng"));
  const hasMapView =
    Number.isFinite(zoom) && Number.isFinite(lat) && Number.isFinite(lng);
  const result = {
    // A bare "?q=..." link (no start param) has no date range of its own —
    // the caller falls back to the current week for the date inputs, since
    // the search itself always covers today through +2 years regardless.
    // A malformed / absurd ?start= or ?end= is dropped (falls back to the
    // current week) rather than handed on as an Invalid/year-0002 Date.
    startDate: start && isUsableDate(new Date(start)) ? new Date(start) : null,
    endDate: end && isUsableDate(new Date(end)) ? new Date(end) : null,
    storyclubs: storyclubs,
    special: special,
    pinmap: pinmap,
    hidecancelled: hidecancelled,
    hidepast: hidepast,
    hidesoldout: hidesoldout,
    hasMapView: hasMapView,
    lat: hasMapView ? lat : null,
    lng: hasMapView ? lng : null,
    zoom: hasMapView ? zoom : null,
    searchTerm: q,
  };
  EVENT_TYPE_FILTERS.forEach(({ param }) => {
    result[param] = typeParams[param];
  });
  return result;
}

function toggleTabContent(tabId, event) {
  const allTabs = document.querySelectorAll(".tab-content-area");
  const clickedTab = document.getElementById(tabId);
  const allButtons = document.querySelectorAll(".header-tab-button");

  // If clicking the already-open tab, close it
  if (clickedTab.style.display === "block") {
    clickedTab.style.display = "none";
    event.target.classList.remove("active");
  } else {
    // Close all tabs
    allTabs.forEach((tab) => (tab.style.display = "none"));
    allButtons.forEach((btn) => btn.classList.remove("active"));

    // Open clicked tab
    clickedTab.style.display = "block";
    event.target.classList.add("active");
  }
}

/**
 * Forces a genuinely fresh copy of events_normalized.json (bypassing the
 * normal auto-rolling cache window) and re-renders the page with it.
 * Wired up to the "Refresh data" button.
 */
function refreshEventsData() {
  const btn = document.getElementById("refreshDataBtn");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Refreshing…";
  }
  // Simplest reliable way to re-run the full init sequence (map, filters,
  // new-events panel, URL params, etc.) against fresh data: reload the page,
  // flagging that this particular load should bypass the cache window.
  sessionStorage.setItem("forceFreshEventsData", "1");
  window.location.reload();
}

// Initialize.
// Runs as soon as this script executes (the DOM above it is already parsed
// by this point, since these <script> tags sit at the end of <body>) rather
// than waiting for the "load" event, which would also wait on the Leaflet
// CDN CSS/JS and anything else on the page. Starting the fetch here lets it
// begin as early as possible instead of stacking behind everything else.
(async () => {
  const forcedRefresh = sessionStorage.getItem("forceFreshEventsData");
  if (forcedRefresh) sessionStorage.removeItem("forceFreshEventsData");

  const eventsListEl = document.getElementById("eventsList");
  if (eventsListEl) {
    eventsListEl.innerHTML =
      '<div class="new-events-placeholder">Loading events… <strong>[Hard refresh this page it is seems to be taking too long…]</strong</div>';
  }

  const result = await loadEventsData(forcedRefresh ? Date.now() : null);
  if (!result) {
    console.error("Failed to load events data");
    if (eventsListEl) {
      eventsListEl.innerHTML =
        '<div class="no-events">Couldn\'t load events data. Please try refreshing the page.</div>';
    }
    PageHealth.markFailed("events data failed to load");
    return;
  }
  eventsData = result.eventsData;
  toursLookup = result.toursLookup;
  venuesLookup = result.venuesLookup;
  performersLookup = result.performersLookup;

  // Display when data was last updated
  displayDataLastUpdated(result.lastUpdateTime);

  // Initialize navigation feedback
  initNavFeedback();

  // Log event-guide-specific counts
  console.log(`  - ${eventsData.clubs?.length || 0} recurring events`);
  console.log(`  - ${eventsData.specificEvents?.length || 0} specific events`);
  console.log(`  - ${eventsData.musicEvents?.length || 0} music events`);
  console.log(`  - ${eventsData.poetryEvents?.length || 0} poetry events`);
  console.log(`  - ${eventsData.folkNights?.length || 0} folk nights`);
  console.log(`  - ${eventsData.irishSessions?.length || 0} Irish sessions`);
  console.log(
    `  - ${Object.keys(eventsData.repertoire_shows || {}).length} touring shows`,
  );
  console.log(
    `  - ${Object.keys(eventsData.festivals || {}).length} festivals`,
  );

  // Flag events with missing geocode
  const checkMissing = (eventsList, label) => {
    const missing = eventsList?.filter((e) => e.geocode_missing) || [];
    if (missing.length > 0) {
      console.warn(`⚠ ${missing.length} ${label} missing geocode data:`);
      missing.forEach((e) => console.warn(`  - ${e.name}: ${e.location}`));
    }
  };
  checkMissing(eventsData.clubs, "recurring events");
  checkMissing(eventsData.specificEvents, "specific events");
  checkMissing(eventsData.musicEvents, "music events");
  checkMissing(eventsData.poetryEvents, "poetry events");

  // The map is created later, by ensureMapInitialized() (called at the end
  // of the first render below), so Leaflet never holds up the events list.

  // Data is now loaded; make it available to event counting
  // (waitForDataThenCount in the HTML checks for this)
  // eventsData is set above at line 2832

  // Check for cached computed events; if not cached, we'll compute in background
  const computedCache = getSchedulesCache();
  let showSpinnerTimer = null;

  // Defer heavy event computation to background to allow page structure to render first
  setTimeout(async () => {
    // Only show spinner overlay if computation is still running after 1 second
    showSpinnerTimer = setTimeout(() => {
      const spinner = document.createElement("div");
      spinner.id = "event-computing-overlay";
      spinner.style.cssText =
        "position: fixed; top: 0; left: 0; width: 100%; height: 100%; background: rgba(255,255,255,0.7); display: flex; align-items: center; justify-content: center; z-index: 9999;";
      spinner.innerHTML =
        '<p style="font-size: 18px; color: #666;">Computing events…</p>';
      document.body.appendChild(spinner);
    }, 1000);

    // Check for URL parameters to determine which events to display
    const urlParams = getEventURLParams();
    if (urlParams) {
      // A shared/bookmarked link encodes its own deliberate filter
      // choices — apply them, but don't let doing so overwrite the
      // visitor's own remembered preferences for next time.
      suppressFilterPrefsSave = true;

      const startDate = urlParams.startDate || getWeekStart(getTodayMidnight());
      const endDate = urlParams.endDate || getWeekEnd(getWeekStart(startDate));

      document.getElementById("storyclubsOn").checked = urlParams.storyclubs;
      document.getElementById("specialOn").checked = urlParams.special;
      EVENT_TYPE_FILTERS.forEach(({ id, param }) => {
        document.getElementById(id).checked = urlParams[param];
      });

      updateDateInputs(startDate, endDate);

      document.getElementById("hideCancelled").checked =
        urlParams.hidecancelled;
      const hidePastEl = document.getElementById("hidePastEvents");
      if (hidePastEl) hidePastEl.checked = urlParams.hidepast || false;
      document.getElementById("hideSoldOutEvents").checked =
        urlParams.hidesoldout || false;
      // Map view. (The map may not exist yet — it loads lazily — so the
      // view is held in pinnedMapView and applied by fitMapToEvents() once
      // it does.) A link carrying lat/lng/zoom needs the view held,
      // otherwise fitMapToEvents() would override it as soon as events are
      // displayed; so such a link also ticks "Pin current map view".
      // Unticking it returns to auto-fit.
      const pinBox = document.getElementById("pinMapView");
      if (urlParams.hasMapView) {
        mapViewPinned = true;
        pinnedMapView = {
          center: [urlParams.lat, urlParams.lng],
          zoom: urlParams.zoom,
        };
        pinBox.checked = true;
        if (map) map.setView(pinnedMapView.center, pinnedMapView.zoom);
      } else {
        mapViewPinned = urlParams.pinmap;
        pinBox.checked = urlParams.pinmap;
      }

      //  restore search term
      if (urlParams.searchTerm) {
        document.getElementById("searchInput").value = urlParams.searchTerm;

        // Behave exactly like "Search All Upcoming"
        await searchAllUpcoming();
      } else {
        await displayEvents(startDate, endDate);
      }

      suppressFilterPrefsSave = false;
    } else {
      // No URL filter params — restore the visitor's own remembered
      // preferences (or the hardcoded defaults, on a first-ever visit)
      // before the first render.
      applyStoredOrDefaultFilterPrefs();
      await showThisWeek();
    }

    // Clear spinner if it was shown
    clearTimeout(showSpinnerTimer);
    const overlay = document.getElementById("event-computing-overlay");
    if (overlay) overlay.remove();

    // Mark events as computed and cached for the day
    setSchedulesCache({ computed: true });
    PageHealth.markReady({
      contentId: "eventsList",
      checks: [
        [
          "still showing a loading message",
          () => !document.querySelector("#eventsList .loading-state, #eventsList .new-events-placeholder"),
        ],
      ],
    });

    // List is built — now bring in the map (markers for everything already
    // displayed are drawn as soon as it exists).
    ensureMapInitialized();
  }, 0);
})();

// -----------------------------------------------------------------------
// NEW EVENTS PANEL
// -----------------------------------------------------------------------

/** Currently-selected period for the New Events panel. */
let newEventsPeriod = "week";

/**
 * Parse a date_added string (DD/MM/YYYY) and return a midnight Date,
 * or null if the field is missing, empty, or malformed.
 * @param {string|undefined} dateAddedStr
 * @returns {Date|null}
 */
function parseDateAdded(dateAddedStr) {
  if (!dateAddedStr || typeof dateAddedStr !== "string") return null;
  const trimmed = dateAddedStr.trim();
  if (!trimmed) return null;
  // parseDateString() is defined in shared_utils.js (DD/MM/YYYY)
  return parseDateString(trimmed);
}

/**
 * Return the cutoff Date (midnight) for the chosen period.
 * @param {'week'|'twoweeks'|'month'} period
 * @returns {Date}
 */
function newEventsCutoff(period) {
  const today = getTodayMidnight(); // shared_utils.js
  const cutoff = new Date(today);
  if (period === "week") cutoff.setDate(cutoff.getDate() - 7);
  else if (period === "twoweeks") cutoff.setDate(cutoff.getDate() - 14);
  else cutoff.setMonth(cutoff.getMonth() - 1);
  return cutoff;
}

/**
 * Check whether a raw JSON record was added within the period.
 * @param {object} record
 * @param {Date}   cutoff
 * @returns {boolean}
 */
function isNewlyAdded(record, cutoff) {
  const d = parseDateAdded(record.date_added);
  return d !== null && d >= cutoff;
}

/**
 * Build a lightweight display card for a newly-added event.
 * We intentionally keep this simple — just name, type badge, upcoming
 * date(s) and location — so as not to duplicate the full card machinery.
 * @param {object} info  - { name, typeBadge, dateStr, location, dateAdded }
 * @returns {HTMLElement}
 */
/**
 * Wrap a full event card (created by createEventElement / createFestivalElement
 * from event_display.js) inside a slim shell that adds the "added" banner.
 *
 * @param {object} info  - { eventData, isFestival, dateAdded }
 * @returns {HTMLElement}
 */
function buildNewEventCard(info) {
  const shell = document.createElement("div");
  shell.className = "new-event-card new-event-card-full";

  // "Added" date banner
  if (info.dateAdded) {
    const addedDate = parseDateAdded(info.dateAdded);
    const addedFormatted = addedDate
      ? String(addedDate.getDate()).padStart(2, "0") +
        "/" +
        String(addedDate.getMonth() + 1).padStart(2, "0") +
        "/" +
        addedDate.getFullYear()
      : info.dateAdded;
    const addedBanner = document.createElement("div");
    addedBanner.className = "new-event-added-banner";
    addedBanner.textContent = "\uD83C\uDD95 added: " + addedFormatted;
    shell.appendChild(addedBanner);
  }

  // Full event card — same as used in the main events list
  try {
    const cardEl = info.isFestival
      ? createFestivalElement(info.eventData)
      : createEventElement(info.eventData);
    // Remove map-click handler — no map visible in this panel
    cardEl.style.cursor = "default";
    cardEl.onclick = null;
    shell.appendChild(cardEl);
  } catch (e) {
    const fallback = document.createElement("div");
    fallback.className = "new-event-name";
    fallback.textContent =
      (info.eventData && info.eventData.name) || "(unnamed)";
    shell.appendChild(fallback);
    console.warn("buildNewEventCard: card creation failed", e);
  }

  return shell;
}

/**
 * Format a Date as "Day DD Mon YYYY" for display.
 * Reuses the module-level DAYS_OF_WEEK / MONTHS_SHORT constants from
 * event_display.js which is loaded before this inline script.
 * @param {Date} d
 * @returns {string}
 */
function formatNewEventDate(d) {
  return `${DAYS_OF_WEEK[d.getDay()]} ${d.getDate()} ${MONTHS_SHORT[d.getMonth()]} ${d.getFullYear()}`;
}

/**
 * Collect all records newly added within `cutoff`, across every source in
 * eventsData, and return an array of { eventData, isFestival, dateAdded,
 * _dateAddedMs, _eventDate } objects ready to be rendered as full cards.
 *
 * Recurring events use their next upcoming occurrence within 6 months.
 * Events with no upcoming date still appear (eventData.date = today as
 * a placeholder so createEventElement doesn't throw).
 *
 * @param {Date} cutoff
 * @returns {object[]}
 */
function collectNewlyAddedEvents(cutoff) {
  if (!eventsData) return [];

  const today = getTodayMidnight();
  const sixMonths = new Date(today);
  sixMonths.setMonth(sixMonths.getMonth() + 6);

  const results = [];

  function dateAddedSortKey(dateAddedStr) {
    const d = parseDateAdded(dateAddedStr);
    return d ? d.getTime() : 0;
  }

  function push(eventData, isFestival, dateAdded, eventDate) {
    results.push({
      eventData,
      isFestival: !!isFestival,
      dateAdded,
      _dateAddedMs: dateAddedSortKey(dateAdded),
      _eventDate: eventDate || null,
    });
  }

  // --- 1. Recurring events (storyclubs) ---
  for (const ev of eventsData.clubs || []) {
    if (!isNewlyAdded(ev, cutoff)) continue;
    if (clubLapseInfo(ev, today).ended) continue; // lapsed: nothing to attend
    const dates = parseSchedule(ev.schedule, today, sixMonths).filter((d) =>
      clubIsActiveOn(ev, d),
    );
    const useDate = dates.length > 0 ? dates[0] : today;
    push(
      createEventData(ev, useDate, "storyclub"),
      false,
      ev.date_added,
      useDate,
    );
  }

  // --- 2. Folk nights ---
  for (const ev of eventsData.folkNights || []) {
    if (!isNewlyAdded(ev, cutoff)) continue;
    const dates = parseSchedule(ev.schedule, today, sixMonths);
    const useDate = dates.length > 0 ? dates[0] : today;
    push(createEventData(ev, useDate, "folk"), false, ev.date_added, useDate);
  }

  // --- 3. Irish sessions ---
  for (const ev of eventsData.irishSessions || []) {
    if (!isNewlyAdded(ev, cutoff)) continue;
    const dates = parseSchedule(ev.schedule, today, sixMonths);
    const useDate = dates.length > 0 ? dates[0] : today;
    push(
      createEventData(ev, useDate, "session"),
      false,
      ev.date_added,
      useDate,
    );
  }

  // --- 4. Specific / story-show events ---
  for (const ev of eventsData.specificEvents || []) {
    if (!isNewlyAdded(ev, cutoff)) continue;
    // expandDatetimes() is defined in event_display.js
    const expanded = expandDatetimes(ev);
    if (expanded.length === 0) continue;
    // Show all dates for the event (each as its own card entry), or
    // just the first upcoming one to keep the panel concise.
    const upcoming = expanded
      .filter(({ date }) => date >= today)
      .sort((a, b) => a.date - b.date);
    const toRender = upcoming.length > 0 ? [upcoming[0]] : [expanded[0]];
    for (const { flatEvent, date } of toRender) {
      const eventData = createEventData(flatEvent, date, "special");
      eventData.eventId = flatEvent.eventId || null;
      eventData.hasEventPage = !!flatEvent.date;
      push(eventData, false, ev.date_added, date);
    }
  }

  // --- 5. Music events ---
  for (const ev of eventsData.musicEvents || []) {
    if (!isNewlyAdded(ev, cutoff)) continue;
    const eventDate = parseDateString(ev.date);
    if (!eventDate) continue;
    const eventData = createEventData(ev, eventDate, "music");
    eventData.eventId = ev.eventId || null;
    eventData.hasEventPage = !!ev.date;
    push(eventData, false, ev.date_added, eventDate);
  }

  // --- 6. Tours (one entry per tour, showing the first upcoming date) ---
  const tours = eventsData.tours || {};
  for (const tourKey in tours) {
    const tour = tours[tourKey];
    if (!isNewlyAdded(tour, cutoff)) continue;
    if (!tour.isMusic && !tour.isSpecial) continue;
    const eventType = tour.isMusic ? "music" : "special";
    const upcomingTourDates = (tour.tour_dates || [])
      .map((td) => ({ td, date: parseDateString(td.date) }))
      .filter(({ date }) => date && date >= today)
      .sort((a, b) => a.date - b.date);
    if (upcomingTourDates.length === 0) continue;
    const { td: firstTd, date: firstDate } = upcomingTourDates[0];
    const mergedEvent = buildTourMergedEvent(tour, tourKey, firstTd);
    push(
      createEventData(mergedEvent, firstDate, eventType),
      false,
      tour.date_added,
      firstDate,
    );
  }

  // --- 7. Touring shows (one entry per show, showing the first upcoming date) ---
  const touringShows = eventsData.repertoire_shows || {};
  for (const showKey in touringShows) {
    const show = touringShows[showKey];
    if (!isNewlyAdded(show, cutoff)) continue;
    const eventType = getRepertoireShowEventType(show);
    const upcomingShowDates = (show.show_dates || [])
      .map((sd) => ({ sd, date: parseDateString(sd.date) }))
      .filter(({ date }) => date && date >= today)
      .sort((a, b) => a.date - b.date);
    if (upcomingShowDates.length === 0) continue;
    const { sd: firstSd, date: firstDate } = upcomingShowDates[0];
    const mergedEvent = buildShowMergedEvent(show, showKey, firstSd);
    push(
      createEventData(mergedEvent, firstDate, eventType),
      false,
      show.date_added,
      firstDate,
    );
  }

  // --- 8. Festivals ---
  const festivals = eventsData.festivals || {};
  for (const [festKey, fest] of Object.entries(festivals)) {
    if (!isNewlyAdded(fest, cutoff)) continue;
    const festStart = parseDateString(fest.start_date);
    const festEnd = parseDateString(fest.end_date);
    if (!festStart || !festEnd) continue;
    const venue = venuesLookup[fest.venue_id] || {};
    const festData = buildFestivalData(
      festKey,
      fest,
      venue,
      festStart,
      festEnd,
    );
    push(festData, true, fest.date_added, festStart);
  }

  // Sort: newest date_added first; within same date, chronological event date.
  results.sort((a, b) => {
    if (b._dateAddedMs !== a._dateAddedMs)
      return b._dateAddedMs - a._dateAddedMs;
    const aMs = a._eventDate ? a._eventDate.getTime() : Infinity;
    const bMs = b._eventDate ? b._eventDate.getTime() : Infinity;
    return aMs - bMs;
  });
  return results;
}

/**
 * Render the New Events panel for the selected period.
 * Called by the three period buttons and also on first open of the panel.
 *
 * @param {'week'|'twoweeks'|'month'} period
 * @param {HTMLElement|null}          [activeBtn]  - The button that was clicked (for styling).
 */
function showNewEvents(period, activeBtn) {
  newEventsPeriod = period;

  // Update active button styling
  document
    .querySelectorAll(".new-events-btn")
    .forEach((b) => b.classList.remove("active"));
  if (activeBtn) activeBtn.classList.add("active");

  const listEl = document.getElementById("newEventsList");

  if (!eventsData) {
    listEl.innerHTML =
      '<div class="new-events-placeholder">Events data not yet loaded — please wait a moment and try again.</div>';
    return;
  }

  const cutoff = newEventsCutoff(period);
  const records = collectNewlyAddedEvents(cutoff);

  listEl.innerHTML = "";

  if (records.length === 0) {
    const msg = document.createElement("div");
    msg.className = "new-events-placeholder";
    msg.textContent =
      "No events with a date_added field found for this period.";
    listEl.appendChild(msg);
    return;
  }

  records.forEach((info) => listEl.appendChild(buildNewEventCard(info)));
}

/**
 * Compute counts for all three periods and populate the summary chips.
 * Called once when the panel is first opened.
 */
function refreshNewEventsCounts() {
  const countsEl = document.getElementById("newEventsCounts");

  const weekCount = collectNewlyAddedEvents(newEventsCutoff("week")).length;
  const twoWeekCount = collectNewlyAddedEvents(
    newEventsCutoff("twoweeks"),
  ).length;
  const monthCount = collectNewlyAddedEvents(newEventsCutoff("month")).length;

  document.getElementById("necWeek").textContent =
    `${weekCount} over last 7 days`;
  document.getElementById("necTwoWeeks").textContent =
    `${twoWeekCount} over last 2 weeks`;
  document.getElementById("necMonth").textContent =
    `${monthCount} over last month`;

  countsEl.style.display = "inline-flex";
}

/**
 * Called when a count chip in the summary bar is clicked.
 * Sets the desired period, opens the panel if collapsed, and renders
 * the matching event list — all without letting the click also
 * re-toggle the <details> element (which would close it again).
 *
 * @param {'week'|'twoweeks'|'month'} period
 * @param {string}                    btnId   - ID of the matching period button inside the panel
 * @param {MouseEvent}                e
 */
function openNewEventsPanelFor(period, btnId, e) {
  e.stopPropagation();
  const panel = document.getElementById("newEventsPanel");
  panel._openedByChip = true; // signal to the toggle listener
  panel.open = true;
  newEventsPeriod = period;
  showNewEvents(period, document.getElementById(btnId));
}

/** (set by event_display.js's load handler),
 * then compute all three counts so they appear in the collapsed title bar
 * without the user needing to open the panel first.
 */
function waitForDataThenCount() {
  // eventsData is initialised to null in event_display.js; wait until
  // loadEventsData() has replaced it with a real object.
  if (
    eventsData !== null &&
    eventsData !== undefined &&
    (eventsData.clubs || eventsData.specificEvents || eventsData.musicEvents)
  ) {
    refreshNewEventsCounts();
  } else {
    setTimeout(waitForDataThenCount, 150);
  }
}
window.addEventListener("load", () => setTimeout(waitForDataThenCount, 200));

// When the panel is opened, render the event cards for the selected period.
document
  .getElementById("newEventsPanel")
  .addEventListener("toggle", function () {
    if (this.open) {
      if (this._openedByChip) {
        this._openedByChip = false; // consume the flag; showNewEvents already called
        return;
      }
      showNewEvents(
        newEventsPeriod,
        document.getElementById("newEventsThisWeekBtn"),
      );
    }
  });
