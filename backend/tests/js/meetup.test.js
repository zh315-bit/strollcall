const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

test("a friend's update is polled and both check-ins require a tap", async () => {
  const script = fs.readFileSync(path.join(__dirname, "../../../frontend/js/meetup.js"), "utf8");
  const data = { selected_id: "plan", walkers: {} };
  const posts = [];
  let poll;
  const context = {
    document: { hidden: false }, setTimeout: fn => { poll = fn; }, clearTimeout: () => {},
    el: (tag, attrs, ...children) => ({ tag, attrs, children, textContent: "" }),
    api: async (url, opts) => {
      assert.equal(opts.headers["X-Invite-Key"], "private-key");
      if (opts.method === "POST") {
        posts.push(opts.body);
        data.walkers.a = opts.body.state;
      }
      return data;
    },
  };
  vm.runInNewContext(script, context);
  const view = { role: "a", selected_id: "plan", candidates: [{ id: "plan", meeting_place_id: "park" }],
    places: { park: { name: "Park" } }, expires_at: new Date(Date.now() + 60000).toISOString() };
  const widget = context.meetupPanel("token", "private-key", view, () => assert.fail());
  await new Promise(setImmediate);
  const [, summary, row] = widget.panel.children;
  const [leave, arrive] = row.children[0];
  data.walkers.b = "arrived";
  await poll();
  assert.match(summary.textContent, /Friend: At the meeting point/);
  assert.equal(posts.length, 0);
  await leave.attrs.onclick();
  assert.equal(leave.disabled, true);
  await arrive.attrs.onclick();
  assert.equal(arrive.disabled, true);
  assert.match(summary.textContent, /You: At the meeting point/);
  assert.equal(JSON.stringify(posts), JSON.stringify([
    { candidate_id: "plan", state: "departed" }, { candidate_id: "plan", state: "arrived" },
  ]));
  widget.stop();
});
