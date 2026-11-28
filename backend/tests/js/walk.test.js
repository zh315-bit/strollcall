// Simulated GPS walk along a real fixture route (pair p1 on the local OSM graph), including a
// detour off the route, a re-plan and both arrivals. Run: node --test backend/tests/js/
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const fs = require("node:fs");

const { WALK, WalkFollower, projectOnRoute, distanceM, formatRemaining, stepInfo, formatStep, promptFor, spokenText, settle, bearingDeg, HeadingTracker, compassFrom } =
  require(path.join(__dirname, "../../../frontend/js/walk.js"));
const fx = JSON.parse(fs.readFileSync(path.join(__dirname, "../../../fixtures/walk_track_p1.json"), "utf8"));

// Deterministic "urban GPS": up to ~12 m of jitter around the true position.
let seed = 42;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31) - 0.5;
const jitter = ([lat, lon], m = 12) => [lat + (rand() * 2 * m) / 111320, lon + (rand() * 2 * m) / (111320 * Math.cos(lat * Math.PI / 180))];

// Points every `step` meters along a polyline, from `fromM` to `toM` meters.
function along(line, fromM, toM, step = 4) {
  const out = [];
  let walked = 0;
  for (let i = 1; i < line.length; i++) {
    const seg = distanceM(line[i - 1], line[i]);
    for (let d = Math.max(0, Math.ceil((fromM - walked) / step) * step); walked + d <= Math.min(toM, walked + seg) && seg > 0; d += step) {
      const t = d / seg;
      out.push([line[i - 1][0] + t * (line[i][0] - line[i - 1][0]), line[i - 1][1] + t * (line[i][1] - line[i - 1][1])]);
    }
    walked += seg;
  }
  return out;
}
const lengthOf = (line) => projectOnRoute(line, line[0]).total;
const legs = () => [
  { name: fx.meetup.name, kind: "meetup", target: [fx.meetup.lat, fx.meetup.lon], geometry: fx.a_leg, steps: fx.a_steps, pois: fx.a_pois },
  { name: fx.destination.name, kind: "destination", target: [fx.destination.lat, fx.destination.lon], geometry: fx.shared_leg, steps: fx.shared_steps, pois: fx.shared_pois },
];

test("a full walk: on route, detour, re-plan, meetup, destination", () => {
  const f = new WalkFollower(legs());
  let t = 0;
  const feed = (p, accuracy = 15) => f.update({ lat: p[0], lon: p[1], accuracy, t: (t += 3) });

  // 1. On the route with GPS jitter for 40% of A's leg (3 s per ~4 m, about walking pace): never off route.
  const aLen = lengthOf(fx.a_leg);
  let prevRemaining = Infinity;
  for (const p of along(fx.a_leg, 0, 0.4 * aLen)) {
    const ev = feed(jitter(p));
    assert.equal(ev.type, "on_route", `false off-route at t=${t}`);
    assert.ok(ev.remainingM <= prevRemaining + 30, "remaining distance only shrinks (allowing jitter)");
    prevRemaining = ev.remainingM;
  }

  // 2. A weak fix is shown but never judged.
  assert.equal(feed(jitter(fx.detour_point), 150).type, "weak_signal");

  // 3. Walk off to the real detour point and stay: off_route first, re-plan after 15 s off route.
  const pivot = along(fx.a_leg, 0.4 * aLen, 0.4 * aLen + 1)[0];
  const types = [];
  let replan = null;
  const track = [...along([pivot, fx.detour_point], 0, distanceM(pivot, fx.detour_point)), ...Array(10).fill(fx.detour_point)];
  for (const p of track) {
    const ev = feed(jitter(p, 5));
    types.push(ev.type);
    if (ev.type === "replan") { replan = ev; break; }
  }
  assert.ok(types.includes("off_route"), "noticed being off the route before re-planning");
  assert.ok(replan, "asked for a re-plan");
  assert.ok(replan.offFor >= WALK.OFF_ROUTE_S && replan.distToRoute > WALK.OFF_ROUTE_M);
  assert.deepEqual(replan.target, [fx.meetup.lat, fx.meetup.lon], "re-plan goes to the same meetup point");
  assert.equal(feed(jitter(fx.detour_point, 5)).type, "off_route", "only one re-plan request at a time");

  // 4. The server's new route (from the fixture, the same endpoint's output) is followed to the meetup.
  f.setRoute(fx.replan_leg, fx.replan_steps);
  let arrived = null;
  for (const p of along(fx.replan_leg, 0, lengthOf(fx.replan_leg))) {
    const ev = feed(jitter(p));
    assert.notEqual(ev.type, "replan", "no re-plan on the new route");
    if (ev.type === "arrived") { arrived = ev; break; }
  }
  assert.ok(arrived, "arrived at the meetup point");
  assert.ok(arrived.toTarget <= WALK.ARRIVE_M && arrived.leg === 0);

  // 5. On together to the destination.
  assert.ok(f.nextLeg());
  arrived = null;
  for (const p of along(fx.shared_leg, 0, lengthOf(fx.shared_leg))) {
    const ev = feed(jitter(p));
    assert.notEqual(ev.type, "replan");
    if (ev.type === "arrived") { arrived = ev; break; }
  }
  assert.ok(arrived && arrived.leg === 1, "arrived at the destination");
  assert.equal(f.nextLeg(), false, "no more legs");
});

test("a fix off the route by less than its own accuracy is not off route", () => {
  const f = new WalkFollower(legs());
  const p = along(fx.a_leg, 0, 100)[20];
  const off = [p[0] + 70 / 111320, p[1]];  // ~70 m north
  for (let t = 0; t <= 30; t += 3) assert.equal(f.update({ lat: off[0], lon: off[1], accuracy: 90, t }).type, "on_route");
});

test("a failed re-plan is retried after a pause", () => {
  const f = new WalkFollower(legs());
  const [lat, lon] = fx.detour_point;
  const seen = [];
  for (let t = 0; t <= 60; t += 3) {
    const ev = f.update({ lat, lon, accuracy: 10, t });
    if (ev.type === "replan") { seen.push(t); f.setRoute(null); }
  }
  assert.deepEqual(seen, [15, 45]);
});

test("remaining time is rounded honestly", () => {
  assert.deepEqual(formatRemaining(10), { min: 1, dist: "50 m" });
  assert.deepEqual(formatRemaining(1234), { min: 15, dist: "1.2 km" });
  assert.equal(formatRemaining(990).dist, "1.0 km");
});

test("the next instruction follows the walker along the real shared leg", () => {
  const f = new WalkFollower(legs());
  f.nextLeg();
  const shown = [];
  for (const p of along(fx.shared_leg, 0, lengthOf(fx.shared_leg), 10)) {
    const ev = f.update({ lat: p[0], lon: p[1], accuracy: 10, t: shown.length * 3 });
    const text = ev.type === "arrived" ? null : formatStep(ev.step);
    if (text && text !== shown[shown.length - 1]) shown.push(text);
  }
  const turns = fx.shared_steps.slice(1).map((s) => s.text);
  // Every turn is announced ahead ("In ... m: ...") and then at the corner ("Now: ..."), in order.
  for (const t of turns) {
    const ahead = shown.findIndex((x) => x.endsWith(`: ${t}`) && !x.startsWith("Now"));
    const now = shown.indexOf(`Now: ${t}`);
    assert.ok(ahead >= 0 && now > ahead, `announced ${t}: ${JSON.stringify(shown)}`);
  }
  assert.ok(shown[0].startsWith(fx.shared_steps[0].text), "starts with the departure step");
});

test("step distances are rounded, never more precise than the map", () => {
  const info = stepInfo(fx.shared_steps, 50, "x");
  assert.equal(info.index, 0);
  assert.match(formatStep(info), /then in 150 m: /);
  assert.equal(stepInfo([], 0, "x"), null);
});

test("points of interest along the real route get one card each, in walking order", () => {
  const f = new WalkFollower(legs());
  const seen = [];
  let t = 0;
  for (const p of along(fx.a_leg, 0, lengthOf(fx.a_leg))) {
    const ev = f.update({ lat: p[0], lon: p[1], accuracy: 12, t: (t += 3) });
    if (ev.poi) seen.push(ev.poi.name);
    if (ev.type === "arrived") break;
  }
  const expected = fx.a_pois.map((p) => p.name);
  assert.ok(seen.length >= expected.length - 1, `cards: ${seen} vs ${expected}`);
  assert.deepEqual(seen, [...new Set(seen)], "each place at most once");
  const order = seen.map((n) => expected.indexOf(n));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), "in the order they lie along the route");
});

test("spoken prompts: departure, each turn ahead and at the corner, arrival; each once, in order", () => {
  const f = new WalkFollower(legs());
  f.nextLeg();
  const said = new Set(), spoken = [];
  let t = 0;
  for (const p of along(fx.shared_leg, 0, lengthOf(fx.shared_leg), 5)) {
    for (let k = 0; k < 2; k++) {  // each position twice: nothing is said twice
      const text = promptFor(f.update({ lat: p[0], lon: p[1], accuracy: 10, t: (t += 2) }), said);
      if (text) spoken.push(text);
    }
  }
  assert.equal(spoken[0], spokenText(fx.shared_steps[0].text));
  for (const step of fx.shared_steps.slice(1)) {
    const tail = spokenText(step.text.charAt(0).toLowerCase() + step.text.slice(1));
    const ahead = spoken.findIndex((x) => x.startsWith("In about") && x.endsWith(`${tail}.`));
    const now = spoken.indexOf(`Now, ${tail}.`);
    assert.ok(now >= 0, `said at the corner: ${tail}\n${spoken.join("\n")}`);
    if (step.along_m - fx.shared_steps[fx.shared_steps.indexOf(step) - 1].along_m > 130) assert.ok(ahead >= 0 && ahead < now);
  }
  assert.equal(spoken[spoken.length - 1], "You've arrived.");
  assert.equal(new Set(spoken).size, spoken.length);
});

test("spoken text spells out street abbreviations, not Saint", () => {
  assert.equal(spokenText("Turn left onto E 20th St"), "Turn left onto East 20th Street");
  assert.equal(spokenText("Bear right onto St Marks Pl"), "Bear right onto St Marks Place");
});

test("a re-plan is announced once", () => {
  const said = new Set();
  const ev = { type: "replan", leg: 0, from: [40.73, -74.0] };
  assert.match(promptFor(ev, said), /off the route/);
  assert.equal(promptFor(ev, said), null);
});

test("the open/close transition settles even if the animation clock stops (hidden tab)", async () => {
  let finished = false;
  const frozen = { finished: new Promise(() => {}), finish() { finished = true; } };
  const t0 = Date.now();
  await settle(frozen, 50);
  assert.ok(finished && Date.now() - t0 >= 240, "ended by the timer, not by the animation");
  const done = { finished: Promise.resolve(), finish() {} };
  const t1 = Date.now();
  await settle(done, 5000);
  assert.ok(Date.now() - t1 < 1000, "a normal animation settles as soon as it finishes");
});

test("heading: unknown until measured, then GPS movement, compass wins while fresh", () => {
  const h = new HeadingTracker();
  const north = [40.7300, -73.9970];
  const up = (m) => [north[0] + m / 111320, north[1]];
  assert.strictEqual(h.heading(0), null);  // never the route's direction as a guess
  h.onFix({ lat: north[0], lon: north[1], accuracy: 10, heading: null, speed: null, t: 0 });
  h.onFix({ lat: up(3)[0], lon: up(3)[1], accuracy: 10, heading: null, speed: null, t: 2 });
  assert.strictEqual(h.heading(2), null);  // 3 m is within GPS noise
  h.onFix({ lat: up(12)[0], lon: up(12)[1], accuracy: 10, heading: null, speed: null, t: 8 });
  assert.ok(Math.abs(h.heading(8)) < 1 || Math.abs(h.heading(8) - 360) < 1);  // walked north
  h.onFix({ lat: up(20)[0], lon: up(20)[1], accuracy: 10, heading: 90, speed: 1.3, t: 12 });
  assert.strictEqual(h.heading(12), 90);  // the phone's own GPS heading while moving
  h.onCompass(200, 13);
  assert.strictEqual(h.heading(14), 200);
  assert.strictEqual(h.heading(20), 90);  // compass went quiet: back to the walked direction
});

test("bearing and compass readings", () => {
  const a = [40.73, -73.99];
  assert.ok(Math.abs(bearingDeg(a, [40.73, -73.98]) - 90) < 0.5);
  assert.ok(Math.abs(bearingDeg(a, [40.72, -73.99]) - 180) < 0.5);
  assert.strictEqual(compassFrom({ webkitCompassHeading: 45 }), 45);
  assert.strictEqual(compassFrom({ absolute: true, alpha: 90 }), 270);  // alpha counts counter-clockwise
  assert.strictEqual(compassFrom({ absolute: true, alpha: 90 }, 90), 0);  // phone turned sideways
  assert.strictEqual(compassFrom({ absolute: false, alpha: 90 }), null);  // relative only: not a compass
});

test("the walking buddy's route changes: a new current leg or a new rest of the walk, and Undo", () => {
  const f = new WalkFollower(legs());
  const via = { ...legs()[0], geometry: [...fx.a_leg.slice(0, 2), ...fx.a_leg.slice(2)], name: fx.meetup.name };
  const old = f.swapLegs([via], "current");
  assert.equal(f.legs.length, 2, "the shared leg after the meetup stays");
  assert.equal(f.current.geometry.length, fx.a_leg.length);
  f.restoreLegs(old);
  assert.deepEqual(f.legs.map((l) => l.name), legs().map((l) => l.name));

  const nearer = { name: "Mid Cafe", kind: "destination", target: fx.a_leg[5], geometry: fx.a_leg.slice(0, 6), steps: [], pois: [] };
  const before = f.swapLegs([nearer], "rest");
  assert.deepEqual(f.legs.map((l) => l.name), ["Mid Cafe"], "a shorter walk replaces everything still ahead");
  const ev = f.update({ lat: fx.a_leg[5][0], lon: fx.a_leg[5][1], accuracy: 10, t: 1 });
  assert.equal(ev.type, "arrived");
  f.restoreLegs(before);
  assert.equal(f.legs.length, 2);
  assert.equal(f.update({ lat: fx.a_leg[0][0], lon: fx.a_leg[0][1], accuracy: 10, t: 2 }).type === "arrived", false,
    "after Undo the walk goes on to the old target");
});

test("place stories yield to directions and read each nearby place at most once per walk", (t) => {
  const { placeStories } = require("../../../frontend/js/walk.js");
  globalThis.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
  t.after(() => { delete globalThis.SpeechSynthesisUtterance; });
  const spoken = [];
  const synth = { speak: line => spoken.push(line), cancel: () => { synth.canceled++; }, canceled: 0 };
  const stories = placeStories(synth);
  const route = { type: "on_route", toTarget: 400, along: 150,
    step: { index: 1, current: { along_m: 90 }, next: {}, toNextM: 180 } };
  const poi = { id: "church" }, text = "St. Mark's Church opened in 1799. Another fact follows.";
  stories.update(route, poi, text, true);  // navigation audio is still loading
  stories.update(route, poi, null, false); // this place has no verified introduction yet
  stories.update({ ...route, type: "weak_signal" }, poi, text, false);
  assert.equal(spoken.length, 0);
  stories.update(route, poi, text, false);
  assert.equal(spoken[0].text, "St. Mark's Church opened in 1799.");
  const corner = { ...route, step: { ...route.step, toNextM: 35 } };
  stories.update(corner, poi, text, false);
  assert.equal(synth.canceled, 1);
  stories.update(route, poi, text, false);
  assert.equal(spoken.length, 1);
  const other = { id: "museum" };
  stories.update(corner, other, text, false);
  stories.update({ ...route, along: 85 }, other, text, false); // step advanced just before the turn
  assert.equal(spoken.length, 1);
  stories.update(route, other, text, false);
  assert.equal(spoken.length, 2);
  spoken[0].onend(); // a delayed callback cannot clear newer speech
  assert.equal(stories.active, true);
  stories.stop();
  assert.equal(stories.active, false);
});
