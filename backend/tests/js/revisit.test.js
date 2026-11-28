const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

test("an existing solo history entry opens with its budget and waits for a fresh start", async () => {
  const html = fs.readFileSync(path.join(__dirname, "../../../frontend/index.html"), "utf8");
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).find(s => s.includes("const state ="));
  const nodes = new Map(), requests = [];
  const element = () => ({
    style: {}, attrs: {}, children: [], handlers: {},
    addEventListener(type, fn) { this.handlers[type] = fn; },
    insertBefore() {}, replaceChildren(...children) { this.children = children; }, scrollIntoView() {},
  });
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  };
  const el = (tag, attrs, ...children) => Object.assign(element(), { tag, attrs, children });
  const record = { solo: "s123", planned_min: 12, dest: { id: "node/3", name: "Corner Cafe", lat: 40.7, lon: -74 } };
  const ctx = {
    URLSearchParams, location: { hash: "#revisit=s123", search: "" },
    document: { getElementById: get, querySelector: get }, myWalks: () => [record],
    localStorage: { getItem: () => "pair" }, el,
    makeMap: () => ({ on() {} }), drawCoverage() {}, loadCoverage: async () => ({}),
    L: { marker: () => ({ addTo: () => ({}) }) }, inCoverage: () => true,
    moreOptions: () => ({}), micButton() {}, exampleButton() {}, demoBanner() {},
    api: async (url, opts) => { requests.push({ url, body: opts.body }); return { status: "over_budget", error: "Allow more time." }; },
  };
  vm.runInNewContext(script, ctx);
  assert.equal(get("create").disabled, true);
  assert.match(get("wish-card").children[0].children[0], /Corner Cafe/);
  assert.equal(requests.length, 0);
  vm.runInNewContext("setOrigin(40.71, -73.98)", ctx);
  assert.equal(get("create").disabled, false);
  await get("create").handlers.click();
  assert.deepEqual(JSON.parse(JSON.stringify(requests)), [{
    url: "/api/solo/revisit",
    body: { origin: { lat: 40.71, lon: -73.98 }, duration_min: 12, destination_id: "node/3",
      last_location: { lat: 40.7, lon: -74 } },
  }]);
  assert.equal(get("solo-result").children[0].children[0].children[0], "Allow more time.");
});
