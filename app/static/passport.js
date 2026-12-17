"use strict";
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" }); };

async function main() {
  document.getElementById("btn-print").addEventListener("click", () => window.print());
  if (Local.native) document.getElementById("btn-print").hidden = true; // the in-app browser can't print
  const j = Local.on ? await Local.api("GET", "bootstrap?days=0") : await (await fetch("/api/bootstrap?days=0")).json();
  const st = j.settings;
  const name = st.full_name || st.name || "Baby";
  document.title = `${name} — vaccine record`;
  document.getElementById("p-name").textContent = name;
  let born = "";
  if (st.dob) {
    born = "Born " + fmt(st.dob);
    if (st.birth_time) { const [y, m, d] = st.dob.split("-").map(Number); const [h, mi] = st.birth_time.split(":").map(Number);
      born += " at " + new Date(y, m - 1, d, h, mi).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); }
    born = [born, st.birth_weight, st.birth_length].filter(Boolean).join(" · ");
  }
  document.getElementById("p-dob").textContent = born;
  if (st.photo) { const img = document.getElementById("p-photo"); img.src = Local.on ? Local.url("photo-avatar") : "/api/photo/avatar?v=" + st.photo; img.hidden = false; }
  const order = j.schedule.vaccines.map((v) => v.id);
  const rank = (d) => (order.includes(d.vaccine) ? order.indexOf(d.vaccine) : order.length);
  const doses = [...j.doses].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || (a.dose || 0) - (b.dose || 0) || a.given.localeCompare(b.given));
  let prev = null;
  document.getElementById("p-rows").innerHTML = doses.map((d) => {
    const cont = prev === d.name; prev = d.name;
    const pl = [d.product, d.lot && "Lot " + d.lot].filter(Boolean).join(" · ");
    return `<tr class="${cont ? "cont" : ""}"><td class="vax">${esc(d.name)}</td><td data-l="Dose">${esc(d.dose ?? "")}</td>
      <td data-l="Date">${d.declined ? "Declined " : ""}${esc(fmt(d.given))}</td><td data-l="Product / lot">${esc(pl)}</td><td data-l="Site">${esc(d.site || "")}</td>
      <td data-l="Given by">${esc(d.provider || "")}</td></tr>`;
  }).join("");
  document.getElementById("p-empty").hidden = doses.length > 0;
  document.getElementById("p-foot").textContent = `Printed ${new Date().toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" })}. Parent-kept record; the clinic's or state registry's record is the official one.`;
}
main();
