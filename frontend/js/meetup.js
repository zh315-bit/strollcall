// One shared panel follows the confirmed plan from its invite into the walking screen.
function meetupPanel(token, key, view, onPlanChange) {
  const url = `/api/invites/${token}/meetup-status`;
  const headers = { "X-Invite-Key": key };
  const selected = view.candidates.find(c => c.id === view.selected_id);
  const friend = view.role === "a" ? "b" : "a";
  const labels = { departed: "On the way", arrived: "At the meeting point" };
  const summary = el("p", { role: "status" });
  const message = el("p", { class: "error", role: "status" });
  let stopped = false, sending = false, timer, revision = 0, mine;
  const buttons = ["departed", "arrived"].map((state, i) =>
    el("button", { type: "button", disabled: "", onclick: () => send(state) },
      i ? "I've arrived" : "I'm on my way"));
  const panel = el("section", { class: "card meetup-status" },
    el("strong", {}, selected ? `Meetup at ${view.places[selected.meeting_place_id].name}` : "Meetup updates"),
    selected ? summary : el("p", {}, "Confirm a plan to share when you leave or arrive."),
    selected ? el("div", { class: "row" }, buttons) : null, message);

  function show(data) {
    if (data.selected_id !== view.selected_id) { stop(); onPlanChange(); return; }
    if (!selected) return;
    mine = data.walkers[view.role];
    const line = `You: ${labels[mine] || "No update yet"} · Friend: ${labels[data.walkers[friend]] || "No update yet"}`;
    if (summary.textContent !== line) summary.textContent = line;
    buttons[0].disabled = sending || !!mine;
    buttons[1].disabled = sending || mine === "arrived";
  }

  function stop() { stopped = true; clearTimeout(timer); }
  async function poll() {
    if (stopped) return;
    if (Date.now() >= Date.parse(view.expires_at)) {
      stop(); buttons.forEach(b => b.disabled = true);
      message.textContent = "This invite has expired."; onPlanChange(); return;
    }
    const current = revision;
    try {
      if (!document.hidden && !sending) {
        const data = await api(url, { headers, cache: "no-store" });
        if (!stopped && current === revision) { message.textContent = ""; show(data); }
      }
    } catch (e) {
      if (!stopped && current === revision) message.textContent = "Couldn't refresh meetup updates. Retrying…";
    } finally {
      if (!stopped) timer = setTimeout(poll, 5000);
    }
  }
  async function send(state) {
    if (sending || stopped) return;
    sending = true; revision++;
    buttons.forEach(b => b.disabled = true);
    try {
      const data = await api(url, { method: "POST", headers, body: { candidate_id: view.selected_id, state } });
      sending = false;
      if (!stopped) { message.textContent = ""; show(data); }
    } catch (e) {
      sending = false;
      if (!stopped) {
        buttons[0].disabled = !!mine;
        buttons[1].disabled = mine === "arrived";
        message.textContent = e.message;
      }
    }
  }
  poll();
  return { panel, stop };
}
