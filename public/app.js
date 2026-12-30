// Plain ES module, no build step. Talks to the Worker over SSE.
const $ = (id) => document.getElementById(id);
const messagesEl = $("messages"), stepsEl = $("steps"), memoryEl = $("memory"), input = $("input"), sendBtn = $("send");

// A stable per-browser session id → same Durable Object → conversation memory survives reloads
let sessionId = localStorage.getItem("bd-session") || crypto.randomUUID();
localStorage.setItem("bd-session", sessionId);

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const addMsg = (cls, html) => {
  const el = document.createElement("div");
  el.className = `msg ${cls}`;
  el.innerHTML = html;
  messagesEl.appendChild(el);
  messagesEl.scrollTop = messagesEl.scrollHeight;
  return el;
};

function renderResult(r) {
  const c = r.classification;
  const similar = r.similar.filter((s) => s.match === "exact");
  const related = r.similar.filter((s) => s.match === "semantic");
  return `<div class="card">
    <h3><span class="badge">${esc(c.category)}</span> &nbsp;${Math.round(c.confidence * 100)}% confidence</h3>
    <p>${esc(c.rootCause)}</p>
    <div class="muted">Evidence</div><ul>${c.evidence.map((e) => `<li><code>${esc(e)}</code></li>`).join("")}</ul>
    ${r.fixes.map((f, i) => `<div><strong>${i + 1}. ${esc(f.title)}</strong> <span class="muted">(risk: ${f.risk})</span>
      <ol>${f.steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol></div>`).join("")}
    ${related.length ? `<div class="muted">Related past failures</div><ul>${related.map((s) => `<li>${esc(s.rootCause)}</li>`).join("")}</ul>` : ""}
    <p class="muted">${similar.length ? `🧠 Seen before ${similar[0].seenCount}× (fingerprint ${esc(r.fingerprint)}). ` : `New failure signature ${esc(r.fingerprint)}. `}
    Self-check: ${r.selfCheck.passed ? "passed" : "flagged"}${r.selfCheck.revised ? " after revision" : ""} · ${r.totalTokens} tokens</p>
  </div>`;
}

function upsertStep(e) {
  stepsEl.querySelector(".empty")?.remove();
  let li = stepsEl.querySelector(`[data-step="${e.name}"]`);
  if (!li) { li = document.createElement("li"); li.dataset.step = e.name; stepsEl.appendChild(li); }
  li.className = e.status;
  const bits = [e.durationMs != null ? `${e.durationMs} ms` : "", e.tokens ? `${e.tokens} tok` : "", e.detail || ""].filter(Boolean);
  li.innerHTML = `${e.status === "done" ? "✓" : e.status === "error" ? "✗" : "…"} ${esc(e.name)}<span class="meta">${esc(bits.join(" · "))}</span>`;
}

async function loadMemory() {
  const rows = await (await fetch("/api/failures")).json();
  memoryEl.innerHTML = rows.length
    ? rows.map((r) => `<li>${esc(r.category)} ×${r.seenCount}<span class="meta">${esc(r.rootCause.slice(0, 90))}</span></li>`).join("")
    : '<li class="empty">No failures learned yet.</li>';
}

async function send(payload, userLabel) {
  sendBtn.disabled = true;
  stepsEl.innerHTML = "";
  addMsg("user", esc(userLabel));
  const botEl = addMsg("bot", '<span class="muted">Working…</span>');
  let tokenText = "";

  const res = await fetch(`/api/session/${sessionId}/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok || !res.body) { botEl.textContent = `Request failed (${res.status})`; sendBtn.disabled = false; return; }

  // Manual SSE parsing: each event is "data: {json}\n\n"
  const reader = res.body.getReader(), dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const events = buf.split("\n\n");
    buf = events.pop() ?? "";
    for (const raw of events) {
      if (!raw.startsWith("data:")) continue;
      const e = JSON.parse(raw.slice(5));
      if (e.type === "step") upsertStep(e);
      else if (e.type === "token") { tokenText += e.text; botEl.textContent = tokenText; }
      else if (e.type === "result") botEl.innerHTML = renderResult(e.result);
      else if (e.type === "error") botEl.innerHTML = `<span style="color:var(--err)">${esc(e.message)}</span>`;
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }
  }
  sendBtn.disabled = false;
  loadMemory();
}

// Restore the conversation from the Durable Object on page load
async function restoreHistory() {
  const rows = await (await fetch(`/api/session/${sessionId}/history`)).json();
  for (const m of rows) {
    if (m.kind === "triage") addMsg("bot", renderResult(JSON.parse(m.content)));
    else addMsg(m.role === "user" ? "user" : "bot", esc(m.kind === "log" ? `📋 ${m.content.slice(0, 80)}…` : m.content));
  }
}

// Sample buttons
(async () => {
  const samples = await (await fetch("/api/samples")).json();
  $("samples").innerHTML = samples.map((s) => `<button data-id="${s.id}">${esc(s.title)}</button>`).join("");
  $("samples").addEventListener("click", (ev) => {
    const id = ev.target?.dataset?.id;
    if (id) send({ sampleId: id }, `📋 Sample: ${ev.target.textContent}`);
  });
  restoreHistory(); loadMemory();
})();

$("form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  send({ message: text }, text.length > 200 ? `📋 Pasted log (${text.split("\n").length} lines)` : text);
});

$("reset").addEventListener("click", async () => {
  await fetch(`/api/session/${sessionId}/reset`, { method: "DELETE" });
  messagesEl.innerHTML = ""; stepsEl.innerHTML = '<li class="empty">Run a triage to see durable steps, timings and token counts.</li>';
});

// Voice input: browser SpeechRecognition (swap for Cloudflare Realtime later, see README "What I'd do next")
$("mic").addEventListener("click", () => {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return alert("Speech recognition is not supported in this browser.");
  const rec = new SR();
  rec.lang = "en-US";
  rec.onresult = (e) => { input.value += (input.value ? " " : "") + e.results[0][0].transcript; };
  rec.start();
});
