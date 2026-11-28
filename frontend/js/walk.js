// In-app walking guidance. Two parts:
// - WalkFollower: pure logic (no DOM), fed one GPS fix at a time; tested in Node (backend/tests/js).
// - startWalk(): the full-screen walking view (map, live position, remaining time, notices).
// Positions stay in the browser. Only a re-plan sends the current position (and the target) to the
// server, which neither stores nor logs it. The track is never saved.

const WALK = {
  OFF_ROUTE_M: 50,      // farther than this from the route ...
  OFF_ROUTE_S: 15,      // ... for this long -> re-plan from here
  ARRIVE_M: 40,         // this close to the meetup point or destination -> arrived
  WEAK_ACCURACY_M: 100, // fixes worse than this are shown but not used to judge route or arrival
  REPLAN_RETRY_S: 30,
  STEP_NOW_M: 20,       // "Now: turn left ..." this close to a turn
  POI_NEAR_M: 40,       // a point of interest this close (plus a little GPS slack) gets its card
  POI_SLACK_M: 15,
  M_PER_MIN: 80,        // the planner's walking speed ("Normal" pace; startWalk takes the chosen one)
};

const M_PER_DEG = 111320;

function _xy(lat, lon, lat0) {
  return [lon * M_PER_DEG * Math.cos(lat0 * Math.PI / 180), lat * M_PER_DEG];
}

function distanceM(a, b) {
  const [ax, ay] = _xy(a[0], a[1], a[0]), [bx, by] = _xy(b[0], b[1], a[0]);
  return Math.hypot(ax - bx, ay - by);
}

// Nearest point of a polyline [[lat, lon], ...] to pos: distance to it, meters along the line
// up to it, and the line's total length.
function projectOnRoute(route, pos) {
  const lat0 = pos[0];
  const [px, py] = _xy(pos[0], pos[1], lat0);
  let best = { dist: Infinity, along: 0, index: 0 }, walked = 0;
  for (let i = 1; i < route.length; i++) {
    const [ax, ay] = _xy(route[i - 1][0], route[i - 1][1], lat0), [bx, by] = _xy(route[i][0], route[i][1], lat0);
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy, len = Math.sqrt(len2);
    const t = len2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
    const d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
    if (d < best.dist) best = { dist: d, along: walked + t * len, index: i - 1 };
    walked += len;
  }
  if (route.length === 1) best = { dist: distanceM(route[0], pos), along: 0, index: 0 };
  return { ...best, total: walked };
}

// Turn instructions (from the server's route) relative to how far along the route we are:
// the step we are on and the next one, with the distance to it.
function stepInfo(steps, along, targetName) {
  if (!steps || !steps.length) return null;
  let i = 0;
  while (i + 1 < steps.length && steps[i + 1].along_m <= along + WALK.STEP_NOW_M) i++;
  const next = steps[i + 1];
  return { current: steps[i], index: i, next: next || null, toNextM: next ? Math.max(0, next.along_m - along) : null,
           finalText: `Arrive at ${targetName}` };
}

function formatStep(info) {
  if (!info) return null;
  if (info.next && info.toNextM <= WALK.STEP_NOW_M * 2) return `Now: ${info.next.text}`;
  if (info.index === 0 && info.current.kind === "depart" && (!info.next || info.toNextM > 60)) {
    return info.next ? `${info.current.text}, then in ${roundDist(info.toNextM)}: ${info.next.text}` : info.current.text;
  }
  return info.next ? `In ${roundDist(info.toNextM)}: ${info.next.text}` : info.finalText;
}

// ---- Spoken prompts (P2): what to say, decided here; speaking is the browser's speech synthesis ----

const SPEAK_AHEAD_M = 120;  // announce a turn once when it is this close ...
const SPEAK_NOW_M = 40;     // ... and again at the corner

// Street abbreviations read badly aloud ("E 20th St"): spell them out for speech only.
const SPOKEN = [[/\bE (?=\d)/g, "East "], [/\bW (?=\d)/g, "West "], [/\bN (?=\d)/g, "North "], [/\bS (?=\d)/g, "South "],
                [/\bSt\b(?!\.? [A-Z])/g, "Street"], [/\bAve\b/g, "Avenue"], [/\bPl\b/g, "Place"], [/\bBlvd\b/g, "Boulevard"],
                [/\bDr\b/g, "Drive"], [/\bRd\b/g, "Road"], [/\bPkwy\b/g, "Parkway"], [/\bLn\b/g, "Lane"], [/\bSq\b/g, "Square"]];
function spokenText(text) {
  return SPOKEN.reduce((t, [re, word]) => t.replace(re, word), text);
}

// The prompt to speak for this event, at most once each (keys remembered in `said`), or null.
function promptFor(ev, said) {
  const once = (key, text) => (said.has(key) ? null : (said.add(key), spokenText(text)));
  if (ev.type === "arrived") return once(`arrived:${ev.leg}`, ev.legKind === "meetup" ? "You're at the meeting point."
    : ev.legKind === "turnaround" ? "You're at the halfway point. Head back when you're ready." : "You've arrived.");
  if (ev.type === "replan") return once(`replan:${ev.leg}:${Math.round(ev.from[0] * 1e4)}`, "You seem to be off the route. Finding a way from here.");
  const info = ev.step;
  if (!info || ev.type !== "on_route") return null;
  if (info.index === 0 && info.current.kind === "depart" && !said.has(`depart:${ev.leg}`)) {
    return once(`depart:${ev.leg}`, info.current.text);
  }
  if (!info.next) return null;
  const key = `${ev.leg}:${info.next.along_m}`;
  if (info.toNextM <= SPEAK_NOW_M) return once(`now:${key}`, `Now, ${info.next.text.charAt(0).toLowerCase()}${info.next.text.slice(1)}.`);
  if (info.toNextM <= SPEAK_AHEAD_M) return once(`ahead:${key}`, `In about ${roundDist(info.toNextM).replace(" m", " meters")}, ${info.next.text.charAt(0).toLowerCase()}${info.next.text.slice(1)}.`);
  return null;
}

// A walk owns its narration state, including after a reroute or a change of leg.
function placeStories(synth) {
  const heard = new Set();
  let active = null;
  function stop() {
    if (!active) return;
    active = null;
    synth.cancel();
  }
  function update(ev, poi, text, blocked) {
    const step = ev?.step;
    // stepInfo advances to the new step just before the corner.
    const atTurn = (step?.next && step.toNextM <= SPEAK_NOW_M)
      || (step?.index > 0 && ev.along - step.current.along_m <= WALK.STEP_NOW_M);
    if (ev?.type !== "on_route" || atTurn || ev.toTarget <= SPEAK_NOW_M || blocked) {
      stop();
      return;
    }
    if (!synth || !poi || !text || active || heard.has(poi.id) || synth.speaking || synth.pending) return;
    let sentence = text;
    if (typeof Intl.Segmenter === "function") {
      sentence = "";
      for (const part of new Intl.Segmenter("en", { granularity: "sentence" }).segment(text)) {
        sentence += part.segment;
        // Place names often contain initials and titles, such as "St. Mark's" or "John J. ...".
        if (!/\b(?:[A-Z]|St|Dr|Mr|Ms|Mrs|Jr|Sr)\.\s*$/.test(sentence)) break;
      }
    }
    const line = new SpeechSynthesisUtterance(sentence.trim());
    line.lang = "en-US";
    line.onend = line.onerror = () => { if (active === line) active = null; };
    heard.add(poi.id);
    active = line;
    synth.speak(line);
  }
  return { update, stop, get active() { return !!active; } };
}

function roundDist(m) {
  const r = m < 95 ? Math.max(10, Math.round(m / 10) * 10) : Math.round(m / 50) * 50;
  return r < 1000 ? `${r} m` : `${(m / 1000).toFixed(1)} km`;
}

// legs: [{ name, kind: "meetup" | "turnaround" | "destination", target: [lat, lon], geometry: [[lat, lon], ...], steps? }]
// ("turnaround": a loop's way out; the next leg leads back to the start)
class WalkFollower {
  constructor(legs, opts = {}) {
    this.legs = legs.map((l) => ({ ...l }));
    this.opts = { ...WALK, ...opts };
    this.leg = 0;
    this.offSince = null;     // time (s) the walker first looked off the route
    this.replanning = false;
    this.lastReplanAt = -Infinity;
    this.arrived = false;
    this.last = null;
    this.seenPois = new Set();
  }

  // The first point of interest of this leg we are near for the first time, or null.
  _nearPoi(pos, accuracy) {
    const reach = this.opts.POI_NEAR_M + Math.min(accuracy || 0, this.opts.POI_SLACK_M);
    for (const p of this.current.pois || []) {
      if (!this.seenPois.has(p.id) && distanceM(pos, [p.lat, p.lon]) <= reach) {
        this.seenPois.add(p.id);
        return p;
      }
    }
    return null;
  }

  get current() { return this.legs[this.leg]; }

  // fix: { lat, lon, accuracy (m), t (s) } -> an event describing the state now:
  // { type: weak_signal | on_route | off_route | replan | arrived, ... }
  update(fix) {
    const o = this.opts, leg = this.current, pos = [fix.lat, fix.lon];
    const p = projectOnRoute(leg.geometry, pos);
    const toTarget = distanceM(pos, leg.target);
    const remainingM = Math.max(p.total - p.along, 0) + (p.dist > o.OFF_ROUTE_M ? p.dist : 0);
    const base = { leg: this.leg, legKind: leg.kind, distToRoute: p.dist, toTarget, remainingM, along: p.along,
                   remainingMin: remainingM / o.M_PER_MIN, accuracy: fix.accuracy,
                   step: stepInfo(leg.steps, p.along, leg.name) };
    this.last = base;
    if (this.arrived) return { type: "arrived", ...base };
    if (!(fix.accuracy <= o.WEAK_ACCURACY_M)) return { type: "weak_signal", ...base };
    base.poi = this._nearPoi(pos, fix.accuracy);

    if (toTarget <= o.ARRIVE_M) {
      this.arrived = true;
      this.offSince = null;
      return { type: "arrived", ...base };
    }
    // A fix off by its own accuracy is not evidence of being off the route.
    if (p.dist > Math.max(o.OFF_ROUTE_M, fix.accuracy)) {
      if (this.offSince === null) this.offSince = fix.t;
      const offFor = fix.t - this.offSince;
      if (offFor >= o.OFF_ROUTE_S && !this.replanning && fix.t - this.lastReplanAt >= o.REPLAN_RETRY_S) {
        this.replanning = true;
        this.lastReplanAt = fix.t;
        return { type: "replan", offFor, from: pos, target: leg.target, ...base };
      }
      return { type: "off_route", offFor, ...base };
    }
    this.offSince = null;
    return { type: "on_route", ...base };
  }

  // A new route for the current leg (after a re-plan), or null when re-planning failed.
  setRoute(geometry, steps, pois) {
    this.replanning = false;
    if (geometry && geometry.length) {
      this.current.geometry = geometry;
      this.current.steps = steps || [];
      this.current.pois = pois || [];
      this.offSince = null;
    }
  }

  // A route change from the walking buddy: new legs for the current one ("current") or for the current
  // one and every one after it ("rest"). Returns the legs it replaced, for restoreLegs (Undo).
  swapLegs(legs, replace = "current") {
    const old = this.legs.slice(this.leg);
    const kept = replace === "rest" ? [] : this.legs.slice(this.leg + 1);
    this.legs = [...this.legs.slice(0, this.leg), ...legs.map((l) => ({ ...l })), ...kept];
    this.arrived = false;
    this.offSince = null;
    this.replanning = false;
    return old;
  }

  restoreLegs(old) {
    this.legs = [...this.legs.slice(0, this.leg), ...old];
    this.arrived = false;
    this.offSince = null;
  }

  // After arriving at the meetup point: on to the destination. Returns false when done.
  nextLeg() {
    if (this.leg + 1 >= this.legs.length) return false;
    this.leg += 1;
    this.arrived = false;
    this.offSince = null;
    return true;
  }
}

// Rounded the way we can stand behind: GPS and our 80 m/min are approximate.
function formatRemaining(m, mPerMin = WALK.M_PER_MIN) {
  const min = Math.max(1, Math.round(m / mPerMin));
  const r50 = Math.max(50, Math.round(m / 50) * 50);
  const dist = r50 < 1000 ? `${r50} m` : `${(m / 1000).toFixed(1)} km`;
  return { min, dist };
}

// Compass bearing (degrees clockwise from north) from a to b.
function bearingDeg(a, b) {
  const [ax, ay] = _xy(a[0], a[1], a[0]), [bx, by] = _xy(b[0], b[1], a[0]);
  return (Math.atan2(bx - ax, by - ay) * 180 / Math.PI + 360) % 360;
}

// Which way the walker faces, for the arrow. Only measured directions, never the route's:
// 1. the phone's compass while it reports (fresh within COMPASS_FRESH_S),
// 2. the GPS heading while moving,
// 3. the direction between fixes once the walker has moved clearly more than the GPS error.
// heading() is null until one of these is known; the map then shows a plain dot.
class HeadingTracker {
  constructor() {
    this.compass = null; this.compassT = -Infinity;
    this.moved = null; this.anchor = null;
  }
  onCompass(deg, t) {
    if (!Number.isFinite(deg)) return;
    this.compass = ((deg % 360) + 360) % 360; this.compassT = t;
  }
  onFix(fix) {
    const { lat, lon, accuracy, heading, speed, t } = fix;
    if (Number.isFinite(heading) && Number.isFinite(speed) && speed >= HeadingTracker.MOVING_MPS) {
      this.moved = heading; this.anchor = { p: [lat, lon], t };
      return;
    }
    if (!this.anchor) { this.anchor = { p: [lat, lon], t }; return; }
    const d = distanceM(this.anchor.p, [lat, lon]);
    if (d >= Math.max(HeadingTracker.MOVE_M, (accuracy || 0) / 2)) {
      this.moved = bearingDeg(this.anchor.p, [lat, lon]); this.anchor = { p: [lat, lon], t };
    }
  }
  heading(t) {
    if (this.compass !== null && t - this.compassT <= HeadingTracker.COMPASS_FRESH_S) return this.compass;
    return this.moved;
  }
}
HeadingTracker.MOVING_MPS = 0.5;     // GPS heading is noise when standing still
HeadingTracker.MOVE_M = 8;           // ... and so is the step between two close fixes
HeadingTracker.COMPASS_FRESH_S = 3;

// A compass reading from a deviceorientation event, corrected for screen rotation; null if none.
function compassFrom(e, screenAngle = 0) {
  if (Number.isFinite(e.webkitCompassHeading)) return (e.webkitCompassHeading + screenAngle) % 360;  // iPhone
  if (e.absolute && Number.isFinite(e.alpha)) return ((360 - e.alpha + screenAngle) % 360 + 360) % 360;
  return null;
}

if (typeof module !== "undefined") {
  module.exports = { WALK, WalkFollower, projectOnRoute, distanceM, formatRemaining, stepInfo, formatStep,
                     placeStories, promptFor, spokenText, settle, bearingDeg, HeadingTracker, compassFrom };
}

// ---- The walking view (browser only) ----

// Where the last tap landed, so the walking screen can open from the "Start walking" button.
let lastTap = null;
if (typeof window !== "undefined") {
  window.addEventListener("pointerdown", (e) => { lastTap = { x: e.clientX, y: e.clientY, t: Date.now() }; },
    { capture: true, passive: true });
}

function tapOrigin() {
  return lastTap && Date.now() - lastTap.t < 2000 ? lastTap : { x: innerWidth / 2, y: innerHeight - 80 };
}

// Opening: a circle grows from the tap until it covers the screen, the map settles in, then the
// instruction bar, stats and buttons slide up. Closing plays it back toward the last tap.
// Reduced motion: a short fade. Without the Web Animations API: no animation at all.
const WALK_OPEN_MS = 560, WALK_CLOSE_MS = 380;

function circleTo(screen, from, opening) {
  const r = Math.hypot(Math.max(from.x, innerWidth - from.x), Math.max(from.y, innerHeight - from.y));
  const small = `circle(22px at ${from.x}px ${from.y}px)`, big = `circle(${Math.ceil(r)}px at ${from.x}px ${from.y}px)`;
  return screen.animate([{ clipPath: opening ? small : big }, { clipPath: opening ? big : small }],
    { duration: opening ? WALK_OPEN_MS : WALK_CLOSE_MS, easing: opening ? "cubic-bezier(.2,.8,.2,1)" : "cubic-bezier(.4,0,.8,.4)", fill: "both" });
}

// An animation whose clock stops (tab hidden, page not painting) must not leave the screen stuck:
// settle after its duration plus a margin either way, then end it.
function settle(anim, ms) {
  return Promise.race([anim.finished.catch(() => {}), new Promise((r) => setTimeout(r, ms + 200))])
    .then(() => { try { anim.finish(); } catch (e) { /* already done or cancelled */ } return anim; });
}

function playWalkOpen(screen, parts) {
  if (!screen.animate) return Promise.resolve();
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
    return settle(screen.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: "ease-out" }), 160);
  }
  const grow = circleTo(screen, tapOrigin(), true);
  parts.map.animate([{ opacity: 0, transform: "scale(.96)" }, { opacity: 1, transform: "none" }],
    { duration: 480, delay: 120, easing: "cubic-bezier(.2,.8,.2,1)", fill: "backwards" });
  parts.slide.forEach((node, i) => node.animate(
    [{ opacity: 0, transform: "translateY(14px)" }, { opacity: 1, transform: "none" }],
    { duration: 360, delay: 220 + i * 60, easing: "cubic-bezier(.2,.8,.2,1)", fill: "backwards" }));
  return settle(grow, WALK_OPEN_MS).then(() => grow.cancel());  // cancel: drop the clip once covered
}

function playWalkClose(screen) {
  if (!screen.animate) return Promise.resolve();
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
    return settle(screen.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 140, fill: "forwards" }), 140);
  }
  return settle(circleTo(screen, tapOrigin(), false), WALK_CLOSE_MS);
}

// Once the map is open: the route draws itself from the start, a pulse marks where to begin, and a
// "Let's go!" card with the buddy pops up in the middle. Then the card fades to just its buddy, which
// flies to the corner and becomes the walking buddy (hidden until it lands). About two seconds; a tap
// or a key skips it. Reduced motion or no Web Animations: none, and the buddy is there from the start.
const WALK_START_MS = 2100, WALK_START_FLY_MS = 420;

function walkStartPlays() {
  return typeof document.body.animate === "function" && !matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function playWalkStart(map, line, summary, buddyEl) {
  const screen = map.getContainer().closest(".walk-screen");
  const show = () => { if (buddyEl) buddyEl.classList.remove("buddy-waiting"); };
  if (!screen || !walkStartPlays()) { show(); return Promise.resolve(); }
  const anims = [];
  const path = line && line.getElement ? line.getElement() : null;
  if (path && path.getTotalLength) {
    const len = Math.ceil(path.getTotalLength());
    path.style.strokeDasharray = `${len} ${len}`;
    anims.push(path.animate([{ strokeDashoffset: len }, { strokeDashoffset: 0 }],
      { duration: 1300, delay: 150, easing: "cubic-bezier(.45,.05,.25,1)", fill: "backwards" }));
  }
  const pulse = line ? L.marker(line.getLatLngs()[0], { interactive: false, keyboard: false,
    icon: L.divIcon({ className: "walk-start-pulse", iconSize: [26, 26] }) }).addTo(map) : null;
  const face = el("div", { class: "buddy", "data-state": "arrived", "aria-hidden": "true" });
  face.innerHTML = typeof BUDDY_SVG === "string" ? BUDDY_SVG : "";
  const words = [el("b", { class: "walk-start-title" }, "Let's go!"), el("span", { class: "walk-start-sub" }, summary)];
  const card = el("div", { class: "walk-start-card", "aria-hidden": "true" }, face.innerHTML ? face : null, ...words);
  screen.append(card);
  const at = "translate(-50%, -50%)";
  anims.push(card.animate([
    { opacity: 0, transform: `${at} scale(.6)` },
    { opacity: 1, transform: `${at} scale(1.06)`, offset: .7 },
    { opacity: 1, transform: `${at} scale(1)` }],
    { duration: 420, easing: "cubic-bezier(.2,.8,.2,1)", fill: "both" }));

  // The fly: the card's buddy lands on the walking buddy's spot at its size, while the rest fades.
  // Without a walking buddy on screen (switched off), the card just flies off toward that corner.
  function fly() {
    const target = buddyEl && !buddyEl.hidden ? buddyEl.querySelector(".buddy") : null;
    const t = target ? target.getBoundingClientRect() : null, f = face.getBoundingClientRect(), c = card.getBoundingClientRect();
    const opts = { duration: WALK_START_FLY_MS, easing: "cubic-bezier(.5,0,.3,1)", fill: "forwards" };
    if (!t || !t.width || !f.width) {
      return card.animate([{ opacity: 1, transform: `${at} scale(1)` }, { opacity: 0,
        transform: `${at} translate(${-Math.round(innerWidth * .3)}px, ${Math.round(innerHeight * .3)}px) scale(.3)` }], opts);
    }
    const ox = f.left + f.width / 2 - c.left, oy = f.top + f.height / 2 - c.top;
    const dx = t.left + t.width / 2 - (c.left + ox), dy = t.top + t.height / 2 - (c.top + oy);
    card.style.transformOrigin = `${ox}px ${oy}px`;
    words.forEach((w) => anims.push(w.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, fill: "forwards" })));
    anims.push(card.animate([{ backgroundColor: getComputedStyle(card).backgroundColor, boxShadow: getComputedStyle(card).boxShadow },
      { backgroundColor: "rgba(0, 0, 0, 0)", boxShadow: "none" }], { duration: 200, fill: "forwards" }));
    return card.animate([{ transform: `${at} scale(1)` },
      { transform: `${at} translate(${dx}px, ${dy}px) scale(${t.width / f.width})` }], opts);
  }

  let done, ended = false, flying = null;
  const finished = new Promise((r) => { done = r; });
  const end = (landed) => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    anims.forEach((a) => { try { a.finish(); } catch (e) { /* already done */ } });
    if (path) path.style.strokeDasharray = "";
    try { if (pulse) pulse.remove(); } catch (e) { /* the walk already ended and took the map */ }
    card.remove();
    show();
    if (landed === true && buddyEl && !buddyEl.hidden) {  // the landing: a little squash, then the bubble
      const real = buddyEl.querySelector(".buddy"), bubble = buddyEl.querySelector(".buddy-bubble");
      if (real) real.animate([{ transform: "scale(1.18, .86)" }, { transform: "scale(.95, 1.05)" }, { transform: "none" }],
        { duration: 360, easing: "ease-out" });
      if (bubble) bubble.animate([{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "none" }],
        { duration: 260, delay: 120, easing: "ease-out", fill: "backwards" });
    }
    screen.removeEventListener("pointerdown", skip, true);
    window.removeEventListener("keydown", skip, true);
    done();
  };
  const skip = () => end(false);
  const timer = setTimeout(() => {
    flying = fly();
    anims.push(flying);
    settle(flying, WALK_START_FLY_MS).then(() => end(true));
  }, WALK_START_MS - WALK_START_FLY_MS);
  screen.addEventListener("pointerdown", skip, true);
  window.addEventListener("keydown", skip, true);
  return finished;
}

// Intros written ahead of time (scripts/make_poi_intros.py); loaded once, no model call here.
let poiIntros = null;
async function loadPoiIntros() {
  if (poiIntros === null) {
    try { poiIntros = (await api("/static/data/poi_intros.json")).intros || {}; } catch (e) { poiIntros = {}; }
  }
  return poiIntros;
}

const POI_ICONS = { park: "🌳", garden: "🌷", "historic site": "🏛️", artwork: "🎨", memorial: "🕊️", landmark: "📍",
  "notable building": "🏢", viewpoint: "🌅", fountain: "⛲", bridge: "🌉", square: "🏙️", market: "🧺",
  cafe: "☕", bakery: "🥐", ice_cream: "🍦", bookstore: "📚" };

// The places a planned route passes (its legs' pois), for the plan preview maps: one pin per place,
// stops left out (the pages number those themselves).
function routePoiMarkers(legs) {
  const seen = new Set();
  return legs.flatMap((leg) => (leg && leg.pois) || []).filter((p) => {
    const k = p.id || `${p.name}|${p.lat}|${p.lon}`;
    if (p.stop || seen.has(k)) return false;
    seen.add(k);
    return true;
  }).map((p) => L.marker([p.lat, p.lon], { icon: L.divIcon({ className: "poi-pin",
    html: POI_ICONS[p.category] || "📍", iconSize: [24, 24] }) }).bindPopup(p.name));
}

function introBlock(intro) {
  if (!intro) return null;
  return el("div", { class: "poi-intro" }, el("p", {}, intro.intro),
    el("p", { class: "muted small" }, "Source: Wikipedia, ",
      el("a", { href: intro.source_url, target: "_blank", rel: "noopener" }, `“${intro.source_title}”`),
      " (", el("a", { href: "https://creativecommons.org/licenses/by-sa/4.0/", target: "_blank", rel: "noopener" }, "CC BY-SA 4.0"),
      "), shortened by Muse Spark using only that text."));
}

function poiCard(p, onClose) {
  const intro = poiIntros && poiIntros[p.id];
  return el("div", { class: "card poi-card", role: "status" },
    el("button", { type: "button", class: "poi-close", "aria-label": "Close", onclick: onClose }, "×"),
    el("h3", {}, `${POI_ICONS[p.category] || "📍"} ${p.name}`),
    el("p", { class: "muted small" }, p.stop ? `Stop ${p.stop} of your walk: ${/^[aeiou]/i.test(p.category) ? "an" : "a"} ${p.category.replace("_", " ")}.`
      : `You're passing ${/^[aeiou]/i.test(p.category) ? "an" : "a"} ${p.category.replace("_", " ")}.`),
    introBlock(intro));
}

// Line icons for the walking screen's floating controls (stroke: currentColor).
const WALK_ICONS = {
  right: "M8 20v-6a5 5 0 0 1 5-5h6M15 5l4 4-4 4",
  slight_right: "M8 20v-7l9-8M11 5h6v6",
  left: "M16 20v-6a5 5 0 0 0-5-5H5M9 5 5 9l4 4",
  slight_left: "M16 20v-7L7 5M13 5H7v6",
  straight: "M12 20V5M7 10l5-5 5 5",
  arrive: "M12 21s-6-5.6-6-10.5a6 6 0 0 1 12 0C18 15.4 12 21 12 21zM12 12.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4z",
  center: "M12 3v3M12 18v3M3 12h3M18 12h3M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8z",
  voiceOn: "M4 9v6h4l5 4V5L8 9H4zM16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11",
  voiceOff: "M4 9v6h4l5 4V5L8 9H4zM17 10l4 4M21 10l-4 4",
  book: "M12 6C9 4 6 4 3 5v14c3-1 6-1 9 1 3-2 6-2 9-1V5c-3-1-6-1-9 1zm0 0v14",
  mapApp: "M9 4 3 6v14l6-2 6 2 6-2V4l-6 2-6-2zM9 4v14M15 6v14",
};

function walkIcon(name, cls = "walk-ico") {
  const node = el("span", { class: cls, "aria-hidden": "true" });
  node.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="${WALK_ICONS[name]}"/></svg>`;
  return node;
}

// The turn card's two lines and icon: "In 80 m, turn right" / "onto Van Reipen Ave".
function stepView(info, targetName) {
  const text = formatStep(info) || `To ${targetName}`;
  const kind = !info ? "straight" : info.next && text !== info.finalText ? (info.next.kind in WALK_ICONS ? info.next.kind : "straight")
    : info.next ? "straight" : "arrive";
  const shown = text.replace(/([Ii]n [^:]+|Now): (\w)/g, (_, a, c) => `${a}, ${c.toLowerCase()}`);
  if (/, then /.test(shown)) return { main: shown, sub: "", kind: "straight" };  // "Head south on …, then in 150 m, …"
  const m = /^(.*?)\s+((?:onto|on)\s.+)$/.exec(shown);
  return m ? { main: m[1], sub: m[2], kind } : { main: shown, sub: "", kind };
}

function startWalk(legs, opts = {}) {
  const mPerMin = opts.mPerMin || WALK.M_PER_MIN;  // the pace chosen in "More options"
  const follower = new WalkFollower(legs, { M_PER_MIN: mPerMin });
  const color = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  let watchId = null, wakeLock = null, routeLine = null, me = null, meCircle = null, targetMarker = null;
  // Facing direction for the arrow: the compass if the phone shares it, else the direction walked.
  const facing = new HeadingTracker();
  const compassEvent = "ondeviceorientationabsolute" in window ? "deviceorientationabsolute" : "deviceorientation";
  const onCompass = (e) => {
    const so = window.screen.orientation;  // window.screen: `screen` below is the walking view
    const deg = compassFrom(e, (so && so.angle) || window.orientation || 0);
    if (deg !== null) { facing.onCompass(deg, Date.now() / 1000); pointArrow(); }
  };
  const listenCompass = () => window.addEventListener(compassEvent, onCompass);
  if (typeof DeviceOrientationEvent !== "undefined" && typeof DeviceOrientationEvent.requestPermission === "function") {
    // iPhone asks once, and only from inside a tap: startWalk runs in the Start walking tap.
    DeviceOrientationEvent.requestPermission().then((s) => { if (s === "granted") listenCompass(); }).catch(() => {});
  } else if (typeof DeviceOrientationEvent !== "undefined") listenCompass();
  function pointArrow() {
    if (!me) return;
    const deg = facing.heading(Date.now() / 1000), node = me.getElement();
    if (!node) return;
    node.classList.toggle("has-heading", deg !== null);
    if (deg === null) return;
    // Turn the short way round (350° -> 10° is +20°, not -340°) so the rotation animates sensibly.
    shown = shown === null ? deg : shown + ((deg - shown % 360 + 540) % 360 - 180);
    node.style.setProperty("--heading", `${Math.round(shown)}deg`);
  }
  let shown = null;

  // Everything floats on a map that fills the screen: the turn card and "To:" top left, map buttons
  // on the right, notices and place cards under the turn card, time, distance and End walk at the bottom.
  const turnIcon = el("span", { class: "walk-turn" });
  const nextMain = el("b", { class: "walk-next" }), nextSub = el("span", { class: "walk-onto" });
  const stepEl = el("div", { class: "walk-step", role: "status", "aria-live": "polite" },
    turnIcon, el("div", { class: "walk-step-text" }, nextMain, nextSub));
  const toEl = el("p", { class: "walk-to" });
  function setStep(info) {
    const v = stepView(info, follower.current.name);
    if (nextMain.textContent === v.main && nextSub.textContent === v.sub) return;
    nextMain.textContent = v.main;
    nextSub.textContent = v.sub;
    turnIcon.replaceChildren(walkIcon(v.kind));
  }
  const statsEl = el("div", { class: "walk-stats" });
  const noticeEl = el("div", { class: "walk-notice", role: "status", "aria-live": "polite" });
  const poiEl = el("div", { class: "walk-poi" });
  let poiShown = null, poiLayers = [];
  // For the recap: when the walk started and which places' cards came up. No positions are kept.
  const startedAt = Date.now(), passed = [];
  const mapEl = el("div", { class: "walk-map" });
  const screenNote = el("p", { class: "walk-note" });
  const fallback = el("a", { class: "walk-btn walk-mapapp", target: "_blank", rel: "noopener", "aria-label": "Open in a map app instead",
    title: "Open in a map app" }, walkIcon("mapApp"), el("span", { class: "walk-btn-label" }, "Open in a map app"));
  const endBtn = el("button", { type: "button", class: "walk-end", onclick: () => finish() }, "End walk");
  // Voice prompts: off unless the walker turned them on (remembered on this phone only).
  // The buddy's voice is ElevenLabs (/api/voice/speak); the phone's own voice reads a line when that
  // is off, slow or fails, so no prompt is lost.
  const phoneVoice = typeof speechSynthesis !== "undefined" && typeof SpeechSynthesisUtterance !== "undefined";
  const player = typeof Audio !== "undefined" ? new Audio() : null;
  const canSpeak = phoneVoice || !!player;
  let cloudVoice = !!player, speakSeq = 0;
  const stories = placeStories(phoneVoice ? speechSynthesis : null);
  let storiesOn = false, lastStoryEvent = null, voiceLoading = false;
  try { storiesOn = phoneVoice && localStorage.getItem("strollcall:stories") === "on"; } catch (e) { /* default off */ }
  function reviewStory() {
    if (!storiesOn || closing) return;
    stories.update(lastStoryEvent, poiShown, poiIntros?.[poiShown?.id]?.intro,
      voiceLoading || (player && !player.paused && player.src !== silence)
      || buddy?.state === "listening" || buddy?.state === "thinking");
  }
  let voiceOn = false;
  try { voiceOn = canSpeak && localStorage.getItem("strollcall:voice") === "on"; } catch (e) { /* default off */ }
  const said = new Set();
  const speaking = (on) => {
    if (!buddy) return;
    if (on && buddy.state === "walking") buddy.set("speaking");
    if (!on && buddy.state === "speaking") buddy.set("walking");
  };
  if (player) {
    player.onplaying = () => speaking(true);
    player.onended = player.onpause = () => speaking(false);
  }
  function hush() {
    stories.stop();
    voiceLoading = false;
    speakSeq++;  // a line still on its way is dropped
    if (player && player.src !== silence) player.pause();  // pausing the silence could undo the unlock
    if (phoneVoice) speechSynthesis.cancel();
  }
  function sayOnPhone(text) {
    if (!phoneVoice) return;
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "en-US";
    u.onstart = () => speaking(true);
    u.onend = () => speaking(false);
    speechSynthesis.speak(u);
  }
  async function say(text) {
    if (!voiceOn || !text) return;
    hush();  // never queue stale prompts behind new ones
    const seq = speakSeq;
    if (cloudVoice) {
      voiceLoading = true;
      try {
        const r = await fetch("/api/voice/speak", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: text.slice(0, 400) }) });
        if (r.status === 503 && /no ElevenLabs key/.test((await r.clone().json().catch(() => ({}))).detail || "")) cloudVoice = false;
        if (!r.ok) throw new Error(`voice ${r.status}`);
        const url = URL.createObjectURL(await r.blob());
        if (seq !== speakSeq || !voiceOn) { URL.revokeObjectURL(url); return; }
        const old = player.src;
        player.src = url;
        if (old.startsWith("blob:") && old !== silence) URL.revokeObjectURL(old);
        await player.play();
        return;
      } catch (e) {
        if (seq !== speakSeq) return;
      } finally {
        if (seq === speakSeq) voiceLoading = false;
      }
    }
    sayOnPhone(text);
  }
  // iPhone plays sound only from a tap, and a line arrives after the tap (it is fetched first): inside the
  // tap, play a moment of silence on the player and say nothing on the phone's voice, so both may speak later.
  let silence = "";
  function unlockAudio() {
    if (player) {
      silence = silence || URL.createObjectURL(encodeWav(new Float32Array(1600), 16000));
      player.src = silence;
      player.play().catch(() => {});
    }
    if (phoneVoice) speechSynthesis.speak(new SpeechSynthesisUtterance(""));
  }
  const voiceLabel = el("span", { class: "walk-btn-label" });
  const voiceBtn = el("button", { type: "button", class: "walk-btn voice-toggle", onclick: () => {
    voiceOn = !voiceOn;
    showVoice();
    try { localStorage.setItem("strollcall:voice", voiceOn ? "on" : "off"); } catch (e) { /* fine */ }
    if (voiceOn) { unlockAudio(); say("Voice prompts on."); }  // inside the tap: unlocks audio on iPhone
    else if (!stories.active) hush();
  } });
  function showVoice() {
    voiceBtn.setAttribute("aria-pressed", String(voiceOn));
    voiceBtn.setAttribute("aria-label", voiceOn ? "Voice prompts on" : "Voice prompts off");
    voiceLabel.textContent = voiceOn ? "Voice on" : "Voice off";
    voiceBtn.replaceChildren(walkIcon(voiceOn ? "voiceOn" : "voiceOff"), voiceLabel);
  }
  showVoice();
  if (voiceOn) unlockAudio();  // Voice was left on: the Start walking tap unlocks sound for this walk
  if (!canSpeak) voiceBtn.hidden = true;
  const storiesBtn = el("button", { type: "button", class: "walk-btn voice-toggle", title: "Read place stories aloud",
    "aria-label": "Read place stories aloud", "aria-pressed": String(storiesOn), onclick: () => {
      storiesOn = !storiesOn;
      storiesBtn.setAttribute("aria-pressed", String(storiesOn));
      try { localStorage.setItem("strollcall:stories", storiesOn ? "on" : "off"); } catch (e) { /* device only */ }
      if (storiesOn) {
        reviewStory();
        if (!stories.active && !speechSynthesis.speaking && !speechSynthesis.pending) {
          speechSynthesis.speak(new SpeechSynthesisUtterance(""));
        }
      } else stories.stop();
    } }, walkIcon("book"), el("span", { class: "walk-btn-label" }, "Place stories"));
  storiesBtn.hidden = !phoneVoice;
  if (storiesOn && !voiceOn) speechSynthesis.speak(new SpeechSynthesisUtterance(""));
  // Like a map app: once your position is known the map zooms in on you and keeps you in the middle.
  // Dragging the map stops that; the button brings you back.
  const FOLLOW_ZOOM = 17;
  let follow = true;
  const recenter = el("button", { type: "button", class: "walk-btn walk-recenter", hidden: "", "aria-label": "Back to my position",
    title: "Back to my position", onclick: () => {
      setFollow(true);
      if (me) map.setView(me.getLatLng(), Math.max(map.getZoom(), FOLLOW_ZOOM));
    } }, walkIcon("center"));

  const top = el("div", { class: "walk-top" }, stepEl, toEl, noticeEl, opts.meetupPanel, poiEl, screenNote);
  const side = el("div", { class: "walk-side" }, recenter, voiceBtn, storiesBtn, fallback);
  const bar = el("div", { class: "walk-bar walk-actions" }, statsEl, el("div", { class: "walk-talk" }), endBtn);
  // The walking buddy (js/buddy.js), bottom left: walks along, celebrates arrival.
  const buddy = typeof makeBuddy === "function" ? makeBuddy() : null;
  if (buddy) buddy.el.hidden = true;  // until the server says the companion is on
  if (buddy && walkStartPlays()) buddy.el.classList.add("buddy-waiting");  // until the "Let's go!" card lands
  const screen = el("div", { class: "walk-screen", role: "dialog", "aria-label": "Walking" }, mapEl, top, side,
    buddy ? buddy.el : null, bar);
  document.body.append(screen);
  // The page (top bar, sky) stays visible under the growing circle; "walking" hides it once covered.
  const opening = playWalkOpen(screen, { map: mapEl, slide: [top, side, buddy ? buddy.el : null, bar].filter(Boolean) })
    .then(() => { if (!closing) { document.body.classList.add("walking"); map.invalidateSize(); } });
  let closing = false;  // ended during the opening: don't hide the page again

  const map = L.map(mapEl, { zoomControl: false }).setView(legs[0].target, 17);
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: OSM_ATTRIBUTION }).addTo(map);
  function setFollow(on) {
    follow = on;
    recenter.hidden = on || !me;  // nothing to come back to before the first position
  }
  map.on("dragstart", () => setFollow(false));
  // The screen's size changes with the phone's browser bars and rotation: let Leaflet re-measure.
  const resize = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => map.invalidateSize()) : null;
  if (resize) resize.observe(mapEl);
  // Room the floating panels take, so a fitted route isn't drawn under them.
  const fitPadding = () => {
    const s = screen.getBoundingClientRect(), t = top.getBoundingClientRect(), b = bar.getBoundingClientRect();
    return { paddingTopLeft: [24, Math.min(t.bottom - s.top + 16, s.height / 2)], paddingBottomRight: [72, Math.min(s.bottom - b.top + 16, s.height / 3)] };
  };

  function showLeg() {
    stories.stop();
    poiEl.replaceChildren(); poiShown = null; lastStoryEvent = null;
    const leg = follower.current;
    if (routeLine) routeLine.remove();
    if (targetMarker) targetMarker.remove();
    routeLine = L.polyline(leg.geometry, { color: color(leg.kind === "meetup" ? "--a" : "--shared") || "#ff5c8a", weight: 7, opacity: .9 }).addTo(map);
    targetMarker = L.marker(leg.target).addTo(map).bindPopup(leg.name);
    poiLayers.forEach((l) => l.remove());
    poiLayers = (leg.pois || []).map((p) => L.marker([p.lat, p.lon], { icon: L.divIcon({ className: "poi-pin" + (p.stop ? " stop-pin" : ""),
      html: p.stop ? String(p.stop) : POI_ICONS[p.category] || "📍", iconSize: [24, 24] }) })
      .addTo(map).bindPopup(p.stop ? `Stop ${p.stop}: ${p.name}` : p.name));
    toEl.textContent = `${leg.kind === "meetup" ? "To the meeting point" : "To"}: ${leg.name}`;
    setStep(stepInfo(leg.steps, 0, leg.name));
    fallback.href = mapsLink(leg.target[0], leg.target[1]);
    map.invalidateSize();
    // The whole route until we know where you are (and after a new route if you're looking around).
    if (me && follow) map.setView(me.getLatLng(), Math.max(map.getZoom(), FOLLOW_ZOOM));
    else map.fitBounds(routeLine.getBounds(), fitPadding());
  }

  function stats(m) {
    const r = formatRemaining(m, mPerMin);
    statsEl.replaceChildren(el("div", { class: "walk-min" }, el("b", {}, `${r.min} min`), el("span", {}, " left")),
      el("div", { class: "walk-dist" }, el("b", {}, r.dist), " to go"));
  }

  function notice(text, kind = "") {
    noticeEl.className = `walk-notice ${kind}`;
    delete noticeEl.dataset.waiting;
    noticeEl.replaceChildren(...(text ? [el("p", {}, text)] : []));
  }

  // The walking buddy's side of the screen (js/buddy.js): what it may know about the walk, and how
  // its route changes are followed and undone. Hidden when the server or this phone switched it off.
  let nearbyLayers = [], companion = null, lastPos = null;
  const legM = (l) => projectOnRoute(l.geometry, l.geometry[0]).total;
  function remainingM() {
    const leg = follower.current;
    const here = lastPos ? projectOnRoute(leg.geometry, lastPos) : null;
    const now = here ? Math.max(here.total - here.along, 0) + (here.dist > WALK.OFF_ROUTE_M ? here.dist : 0) : legM(leg);
    return now + follower.legs.slice(follower.leg + 1).reduce((m, l) => m + legM(l), 0);
  }
  function walkState() {
    const leg = follower.current, last = follower.legs[follower.legs.length - 1];
    const here = lastPos || leg.geometry[0];  // before the first fix: the start of this part of the route
    const loop = follower.legs[0].kind === "turnaround";  // a loop ends where it began
    return { lat: here[0], lon: here[1], target_lat: leg.target[0], target_lon: leg.target[1], target_name: leg.name,
             target_kind: leg.kind, target_category: leg.category || null,
             start_lat: loop ? last.target[0] : null, start_lon: loop ? last.target[1] : null,
             fixed_target: !!opts.withFriend, m_per_min: mPerMin, minutes_left: Math.round(remainingM() / mPerMin * 10) / 10,
             avoid: leg.avoid || opts.avoid || [], stops: (leg.pois || []).filter((p) => p.stop).length };
  }
  function refresh() {
    showLeg();
    const leg = follower.current, here = lastPos ? projectOnRoute(leg.geometry, lastPos) : null;
    stats(here ? Math.max(here.total - here.along, 0) : legM(leg));
    setStep(stepInfo(leg.steps, here ? here.along : 0, leg.name));
  }
  function markNearby(places) {
    nearbyLayers.forEach((l) => l.remove());
    nearbyLayers = places.map((p) => L.marker([p.lat, p.lon], { icon: L.divIcon({ className: "poi-pin nearby-pin",
      html: POI_ICONS[p.category] || (p.category === "cafe" ? "☕" : "📍"), iconSize: [28, 28] }) })
      .addTo(map).bindPopup(`${p.name} · ${p.walk_min} min`));
  }
  async function startBuddy() {
    if (!buddy) return;
    let off = false;
    // ?buddy=off (or =on) in the page address switches it for this phone, remembered here.
    try {
      const asked = /[?&]buddy=(on|off)\b/.exec(location.search);
      if (asked) localStorage.setItem("strollcall:buddy", asked[1]);
      off = localStorage.getItem("strollcall:buddy") === "off";
    } catch (e) { off = /[?&]buddy=off\b/.test(location.search); }
    let status = { enabled: false, voice: false };
    if (!off) { try { status = await api("/api/companion"); } catch (e) { /* unreachable: leave it hidden */ } }
    if (closing || !status.enabled || typeof startCompanion !== "function") return;
    buddy.el.hidden = false;
    companion = startCompanion(buddy, {
      voice: status.voice, talkSlot: bar.querySelector(".walk-talk"), state: walkState, mark: markNearby,
      speak: (text) => say(text),
      apply(answer) {
        const old = follower.swapLegs(answer.legs, answer.replace);
        noticeEl.classList.contains("arrived") && notice("");
        if (buddy.state === "arrived") buddy.set("walking");
        refresh();
        return () => { follower.restoreLegs(old); refresh(); };
      },
    });
  }

  async function replan(ev) {
    notice("You seem to be off the route. Finding a way from where you are…", "warn");
    try {
      const leg = await api("/api/walk/route", { method: "POST", body: {
        origin: { lat: ev.from[0], lon: ev.from[1] }, target: { lat: ev.target[0], lon: ev.target[1] } } });
      follower.setRoute(leg.geometry, leg.steps, leg.pois);
      showLeg();
      notice("New route from where you are.", "ok");
      if (opts.onReplan) opts.onReplan(leg);
    } catch (e) {
      follower.setRoute(null);
      notice(`Couldn't find a new route (${e.message}). Head back toward the line, or use a map app.`, "warn");
    }
  }

  function arrivedCard() {
    const leg = follower.current, more = follower.leg + 1 < follower.legs.length;
    if (companion) companion.arrived();
    else if (buddy) buddy.set("arrived");
    const turn = leg.kind === "turnaround";
    const acc = follower.last && follower.last.accuracy ? ` (your phone's location is accurate to about ${Math.round(follower.last.accuracy)} m)` : "";
    noticeEl.className = "walk-notice arrived";
    noticeEl.replaceChildren(el("div", { class: "card arrival" },
      el("h2", {}, turn ? `You're at ${leg.name}` : more ? "You're at the meeting point" : "You've arrived"),
      el("p", {}, `You're within about ${WALK.ARRIVE_M} m of ${leg.name}${acc}.`),
      more && !turn ? el("p", { class: "muted" }, "Look around for your friend.") : null,
      leg.id && poiIntros && poiIntros[leg.id] ? introBlock(poiIntros[leg.id]) : null,
      el("div", { class: "row" }, more
        ? el("button", { class: "primary", onclick: () => { follower.nextLeg(); showLeg(); notice(""); if (buddy) buddy.set("walking"); } },
          turn ? "Head back to the start" : `Walk on together to ${follower.legs[follower.leg + 1].name}`)
        : el("button", { class: "primary", onclick: () => finish(true) }, "Finish walk"))));
  }

  function showPoiCard() {
    poiEl.replaceChildren(poiCard(poiShown, () => {
      stories.stop(); poiEl.replaceChildren(); poiShown = null;
    }));
  }

  function onFix(pos) {
    if (closing) return;
    const fix = { lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy: pos.coords.accuracy, t: pos.timestamp / 1000 };
    const ll = [fix.lat, fix.lon];
    lastPos = ll;
    facing.onFix({ ...fix, heading: pos.coords.heading, speed: pos.coords.speed });
    const first = !me;
    if (!me) {
      meCircle = L.circle(ll, { radius: fix.accuracy, weight: 1, opacity: .4, fillOpacity: .1 }).addTo(map);
      // A dot until a direction is known, then an arrow pointing the way you face (the map stays north-up).
      me = L.marker(ll, { interactive: false, keyboard: false, zIndexOffset: 1000, icon: L.divIcon({
        className: "walk-me", iconSize: [36, 36], iconAnchor: [18, 18],
        html: '<svg viewBox="-18 -18 36 36" aria-hidden="true"><path class="walk-me-arrow" d="M0 -15 L10 10 L0 4 L-10 10 Z"/>'
            + '<circle class="walk-me-dot" r="8"/></svg>' }) }).addTo(map);
    } else { me.setLatLng(ll); meCircle.setLatLng(ll).setRadius(fix.accuracy); }
    pointArrow();
    if (first) setFollow(follow);  // the button may show from now on
    if (first && follow) map.setView(ll, FOLLOW_ZOOM);  // jump in from the route overview
    else if (follow) map.panTo(ll);
    const ev = follower.update(fix);
    lastStoryEvent = ev;
    const prompt = promptFor(ev, said);
    say(prompt);
    if (ev.type !== "arrived") setStep(ev.step);
    if (ev.type === "arrived") statsEl.replaceChildren(el("div", { class: "walk-min" }, el("b", {}, "Arrived")),
      el("div", { class: "walk-dist" }, el("b", {}, `~${WALK.ARRIVE_M} m`), " or closer"));
    else stats(ev.remainingM);
    if (ev.poi) {
      poiShown = ev.poi;
      passed.push({ id: ev.poi.id, name: ev.poi.name, category: ev.poi.category });
      showPoiCard();
    } else if (poiShown && distanceM(ll, [poiShown.lat, poiShown.lon]) > 2 * WALK.POI_NEAR_M + WALK.POI_SLACK_M) {
      poiEl.replaceChildren(); poiShown = null;  // walked on
    }
    if (!prompt || !voiceOn) reviewStory();
    if (ev.type === "weak_signal") notice(`Weak GPS signal (about ${Math.round(fix.accuracy)} m). Times are rough until it improves.`, "warn");
    else if (ev.type === "off_route") notice(ev.offFor > 5 ? "You may be off the route…" : "", ev.offFor > 5 ? "warn" : "");
    else if (ev.type === "replan") replan(ev);
    else if (ev.type === "arrived") { if (!noticeEl.classList.contains("arrived")) arrivedCard(); }
    else if (!follower.replanning && (noticeEl.classList.contains("warn") || noticeEl.dataset.waiting)) notice("");
    if (opts.onEvent) opts.onEvent(ev);
  }

  // The screen-on note shows for a while at the start, then gets out of the map's way.
  function note(text) {
    screenNote.textContent = text;
    setTimeout(() => { screenNote.textContent = ""; }, 9000);
  }
  async function keepAwake() {
    if (!("wakeLock" in navigator)) {
      note("Keep your screen on while walking: a web page can't follow you in the background, and this phone can't keep the screen awake for us.");
      return;
    }
    try {
      wakeLock = await navigator.wakeLock.request("screen");
      if (!screenNote.dataset.shown) note("Your screen stays on while you walk: a web page can't follow you in the background.");
    } catch (e) {
      note("Keep your screen on while walking: a web page can't follow you in the background.");
    }
    screenNote.dataset.shown = "1";
  }
  const onVisible = () => { if (document.visibilityState === "visible" && watchId !== null) keepAwake(); };
  document.addEventListener("visibilitychange", onVisible);

  function finish(done) {
    if (companion) companion.stop();
    hush();
    if (watchId !== null) navigator.geolocation.clearWatch(watchId);
    watchId = null;
    if (wakeLock) wakeLock.release().catch(() => {});
    wakeLock = null;
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener(compassEvent, onCompass);
    if (resize) resize.disconnect();
    closing = true;
    document.body.classList.remove("walking");  // the page comes back under the shrinking circle
    screen.querySelectorAll("button").forEach((b) => b.setAttribute("disabled", ""));
    playWalkClose(screen).then(() => { map.remove(); screen.remove(); });
    if (opts.onFinish) opts.onFinish(!!done, {
      minutes: Math.max(1, Math.round((Date.now() - startedAt) / 60000)), places: passed,
      finished_at: new Date().toISOString() });
  }

  loadPoiIntros().then(() => {
    if (!closing && poiShown) { showPoiCard(); reviewStory(); }
  });
  showLeg();
  const total = follower.legs.reduce((m, l) => m + legM(l), 0), r = formatRemaining(total, mPerMin);
  const loop = follower.legs[0].kind === "turnaround";
  const starting = opening.then(() => (closing ? null : playWalkStart(map, routeLine,
    `${r.min} min · ${r.dist} · ${loop ? "a loop back here" : `to ${follower.legs[follower.legs.length - 1].name}`}`,
    buddy ? buddy.el : null)));
  startBuddy();
  stats(projectOnRoute(follower.current.geometry, follower.current.geometry[0]).total);
  keepAwake();
  if (!navigator.geolocation) {
    notice("This browser can't share your location. Use a map app instead.", "warn");
  } else {
    notice("Finding your location…");
    noticeEl.dataset.waiting = "1";
    watchId = navigator.geolocation.watchPosition(onFix,
      (e) => notice(e.code === 1 ? "Location permission was denied. Allow it in your browser settings, or use a map app." : "Location unavailable right now. Still trying…", "warn"),
      { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 });
  }
  return { follower, finish, opening, starting };
}
