import express from "express";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const app = express();
app.use(express.json());

const CONFIG_PATH = path.resolve("./config.json");
const EVENTS_PATH = path.resolve("./events.jsonl");

const round2 = (n) => Number(Number(n).toFixed(2));
const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
const esc = (s) =>
  String(s ?? "-").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function loadConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8"));
}

function appendEvent(record) {
  fs.appendFileSync(EVENTS_PATH, JSON.stringify(record) + "\n", "utf-8");
}

function readEvents() {
  if (!fs.existsSync(EVENTS_PATH)) return [];
  return fs
    .readFileSync(EVENTS_PATH, "utf-8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

function authClient(req, res) {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    res.status(500).json({ error: "Erreur lecture config.json", detail: err.message });
    return null;
  }

  const { clientSlug } = req.params;
  const clientCfg = config.clients?.[clientSlug];
  if (!clientCfg) {
    res.status(404).json({ error: `Client inconnu : ${clientSlug}` });
    return null;
  }

  if (req.header("x-cadence-token") !== clientCfg.token) {
    res.status(401).json({ error: "Token invalide" });
    return null;
  }

  return { clientSlug, clientCfg };
}

function calculerOffreRemise(payload, clientCfg) {
  const { client, mail, eventName, churnReason, offerName, Price, MRR, totalCollected } = payload ?? {};
  const price = Number(Price);
  const mrr = Number(MRR ?? 0);
  const collected = totalCollected == null ? 0 : Number(totalCollected);

  if (typeof client !== "string" || !client.trim() || typeof mail !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail.trim())) {
    return { statut: "QUARANTAINE", raison: "IDENTITE_INVALIDE", eventName: eventName ?? null };
  }
  if (typeof eventName !== "string" || !eventName.trim()) {
    return { statut: "QUARANTAINE", raison: "EVENT_NAME_MANQUANT" };
  }
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(mrr) || mrr < 0 || !Number.isFinite(collected) || collected < 0) {
    return { statut: "QUARANTAINE", raison: "MONTANT_INVALIDE", eventName };
  }

  const rule = { ...(clientCfg.defaultRule ?? {}), ...(clientCfg.eventRules?.[eventName] ?? {}) };
  let discountPct = Number(rule.discountPct ?? 0);
  const moisEquivalents = collected / Math.max(mrr, price, 1);

  if (moisEquivalents >= Number(rule.tenureBonusMonths ?? 3)) {
    discountPct += Number(rule.tenureBonusPct ?? 0);
  } else if (moisEquivalents < 1) {
    discountPct -= Number(rule.newClientPenaltyPct ?? 0);
  }

  discountPct = clamp(discountPct, 0, Number(rule.maxDiscountPct ?? 25));
  const minPrice = price * clamp(Number(rule.minPriceRatio ?? 0.75), 0, 1);
  const prixRemise = round2(Math.max(minPrice, price * (1 - discountPct / 100)));

  return {
    statut: "OK",
    offerId: "off_" + crypto.randomBytes(4).toString("hex"),
    eventName,
    churnReason: churnReason ?? null,
    client: client.trim(),
    mail: mail.trim(),
    offerName: offerName ?? null,
    prixInitial: round2(price),
    prixRemise,
    remisePct: round2(((price - prixRemise) / price) * 100),
    economieClient: round2(price - prixRemise),
    attributionWindowDays: Number(rule.attributionWindowDays ?? 14),
    sendCallback: Boolean(rule.sendCallback ?? true),
  };
}

// 1. Signal churn -> calcul + callback + log
app.post("/webhooks/churn/:clientSlug", async (req, res) => {
  const auth = authClient(req, res);
  if (!auth) return;

  const { clientSlug, clientCfg } = auth;
  const resultat = calculerOffreRemise(req.body, clientCfg);
  const createdAt = new Date().toISOString();
  let callbackStatus = "SKIPPED";

  if (resultat.statut === "OK" && resultat.sendCallback && clientCfg.callbackUrl) {
    try {
      const headers = { "Content-Type": "application/json" };
      if (clientCfg.callbackToken) headers.Authorization = `Bearer ${clientCfg.callbackToken}`;

      const response = await fetch(clientCfg.callbackUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ clientSlug, ...resultat, createdAt }),
      });
      callbackStatus = response.ok ? `SENT_${response.status}` : `FAILED_${response.status}`;
    } catch {
      callbackStatus = "NETWORK_ERROR";
    }
  }

  const entry = {
    type: "OFFER",
    clientSlug,
    ...resultat,
    callbackStatus,
    attributionStatus: resultat.statut === "OK" ? "PENDING" : "NONE",
    createdAt,
  };

  appendEvent(entry);
  return res.status(200).json(entry);
});

// 2. Réconciliation outcome
app.post("/webhooks/outcome/:clientSlug", (req, res) => {
  const auth = authClient(req, res);
  if (!auth) return;

  const { offerId, outcome, collectedAmount, note } = req.body ?? {};
  if (!offerId || !["ACCEPTED", "REJECTED", "MANUAL_OVERRIDE"].includes(outcome)) {
    return res.status(400).json({
      error: "Payload attendu : { offerId, outcome: ACCEPTED | REJECTED | MANUAL_OVERRIDE, collectedAmount?, note? }",
    });
  }

  const parsedAmount = collectedAmount != null ? Number(collectedAmount) : null;
  if (parsedAmount !== null && (!Number.isFinite(parsedAmount) || parsedAmount < 0)) {
    return res.status(400).json({ error: "collectedAmount invalide" });
  }

  const record = {
    type: "OUTCOME",
    clientSlug: auth.clientSlug,
    offerId,
    outcome,
    collectedAmount: parsedAmount !== null ? round2(parsedAmount) : null,
    note: note ?? null,
    recordedAt: new Date().toISOString(),
  };

  appendEvent(record);
  return res.status(200).json(record);
});

// 3. Dashboard + simulateur
app.get("/dashboard", (req, res) => {
  const all = readEvents();
  const offers = all.filter((e) => e.type === "OFFER");
  const outcomeByOffer = new Map(all.filter((e) => e.type === "OUTCOME").map((o) => [o.offerId, o]));

  const okOffers = offers.filter((o) => o.statut === "OK");
  const accepted = okOffers.filter((o) => outcomeByOffer.get(o.offerId)?.outcome === "ACCEPTED");
  const caRecupere = round2(
    accepted.reduce((sum, o) => sum + Number(outcomeByOffer.get(o.offerId)?.collectedAmount ?? o.prixRemise ?? 0), 0)
  );

  const simPrice = Number(req.query.price || 300);
  const simMrr = Number(req.query.mrr || 300);
  const simCollected = Number(req.query.collected || 1200);
  const simEvent = String(req.query.eventName || "subscription.cancel_requested");
  let simResult = null;

  if (req.query.simulate === "1") {
    let cfg = {};
    try {
      cfg = loadConfig().clients?.acme ?? {};
    } catch {}
    simResult = calculerOffreRemise(
      { client: "Simu SAS", mail: "simu@exemple.fr", eventName: simEvent, Price: simPrice, MRR: simMrr, totalCollected: simCollected },
      cfg
    );
  }

  const rowsHtml = [...offers]
    .reverse()
    .slice(0, 30)
    .map((o) => {
      const out = o.offerId ? outcomeByOffer.get(o.offerId) : null;
      const badge = out ? out.outcome : o.attributionStatus || o.statut;
      return `<tr>
        <td><code>${esc(o.offerId)}</code></td>
        <td>${esc(o.clientSlug)}</td>
        <td>${esc(o.client)}</td>
        <td>${esc(o.eventName)}</td>
        <td>${esc(o.prixInitial)} € → <strong>${esc(o.prixRemise)} €</strong> (${esc(o.remisePct)}%)</td>
        <td>${esc(o.callbackStatus)}</td>
        <td><strong>${esc(badge)}</strong>${out?.collectedAmount != null ? ` (${esc(out.collectedAmount)} €)` : ""}</td>
      </tr>`;
    })
    .join("");

  res.send(`<!doctype html>
<html lang="fr">
<head>
  <meta charset="utf-8" />
  <title>Cadence — MVP</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 24px; background: #faf7f2; color: #1a1a1a; }
    .kpis, form { display: flex; gap: 14px; flex-wrap: wrap; margin-bottom: 20px; }
    .card, form, pre { background: #fff; border: 1px solid #e5dfd5; border-radius: 10px; padding: 14px 18px; }
    .val { font-size: 22px; font-weight: 700; color: #e85d04; margin-top: 4px; }
    table { width: 100%; border-collapse: collapse; background: #fff; border-radius: 10px; overflow: hidden; }
    th, td { padding: 10px 12px; border-bottom: 1px solid #eee; text-align: left; font-size: 13px; }
    th { background: #f3eee6; }
    form { align-items: end; }
    label { display: flex; flex-direction: column; font-size: 12px; gap: 4px; }
    input, select, button { padding: 7px 10px; border-radius: 6px; border: 1px solid #ccc; }
    button { background: #e85d04; color: #fff; border: none; font-weight: 600; cursor: pointer; }
  </style>
</head>
<body>
  <h1>Cadence — MVP & Réconciliation</h1>
  <div class="kpis">
    <div class="card"><div>Offres OK</div><div class="val">${okOffers.length}</div></div>
    <div class="card"><div>Offres acceptées</div><div class="val">${accepted.length}</div></div>
    <div class="card"><div>CA récupéré</div><div class="val">${caRecupere} €</div></div>
    <div class="card"><div>Part 10 %</div><div class="val">${round2(caRecupere * 0.1)} €</div></div>
  </div>

  <form method="GET" action="/dashboard">
    <input type="hidden" name="simulate" value="1" />
    <label>Event
      <select name="eventName">
        <option value="subscription.cancel_requested" ${simEvent === "subscription.cancel_requested" ? "selected" : ""}>subscription.cancel_requested</option>
        <option value="invoice.payment_failed" ${simEvent === "invoice.payment_failed" ? "selected" : ""}>invoice.payment_failed</option>
        <option value="discount.expiring" ${simEvent === "discount.expiring" ? "selected" : ""}>discount.expiring</option>
      </select>
    </label>
    <label>Price (€)<input type="number" name="price" value="${simPrice}" /></label>
    <label>MRR (€)<input type="number" name="mrr" value="${simMrr}" /></label>
    <label>Total collecté (€)<input type="number" name="collected" value="${simCollected}" /></label>
    <button type="submit">Simuler</button>
  </form>
  ${simResult ? `<pre>${esc(JSON.stringify(simResult, null, 2))}</pre>` : ""}

  <table>
    <thead>
      <tr><th>Offer ID</th><th>Client</th><th>Compte</th><th>Event</th><th>Tarif</th><th>Callback</th><th>Réconciliation</th></tr>
    </thead>
    <tbody>${rowsHtml || '<tr><td colspan="7">Aucun événement enregistré.</td></tr>'}</tbody>
  </table>
</body>
</html>`);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Cadence MVP : http://localhost:${PORT}/dashboard`));