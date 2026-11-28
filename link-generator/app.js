const crypto = require("crypto");
const dotenv = require("dotenv");
const express = require("express");
const mongoose = require("mongoose");
const net = require("net");
const { UAParser } = require("ua-parser-js");

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;
const RETENTION_DAYS = 30;
const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;
const SECURITY_LOG_DAYS = 7;
const SECURITY_LOG_MS = SECURITY_LOG_DAYS * 24 * 60 * 60 * 1000;
const ALLOWED_DESTINATIONS = {
    tiktok: "https://www.tiktok.com/",
    instagram: "https://www.instagram.com/",
    youtube: "https://www.youtube.com/",
};

app.set("trust proxy", 1);
app.use(express.json({ limit: "16kb" }));

if (!process.env.MONGODB_URI) {
    console.error("❌ MONGODB_URI manquant dans la configuration.");
    process.exit(1);
}
if (!/^\d{1,30}$/.test(process.env.ADMIN_CHAT_ID || "")) {
    console.error("❌ ADMIN_CHAT_ID doit contenir l’identifiant Telegram privé de l’administrateur.");
    process.exit(1);
}

const linkSchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true },
    platform: { type: String, enum: Object.keys(ALLOWED_DESTINATIONS), required: true },
    chatId: { type: String, required: true, index: true },
    created: { type: Date, default: Date.now },
});
const Link = mongoose.model("Link", linkSchema);

const captureSchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true },
    consent: {
        ip: { type: Boolean, required: true },
        device: { type: Boolean, required: true },
        location: { type: Boolean, required: true },
        acceptedAt: { type: Date, required: true },
    },
    ip: { type: String, default: null },
    device: {
        browser: { type: String, default: null },
        operatingSystem: { type: String, default: null },
        language: { type: String, default: null },
    },
    location: {
        latitude: { type: Number, default: null },
        longitude: { type: Number, default: null },
        accuracy: { type: Number, default: null },
    },
    capturedAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true, index: { expires: 0 } },
});
const Capture = mongoose.model("Capture", captureSchema);

const accessEventSchema = new mongoose.Schema({
    linkId: { type: String, required: true, index: true },
    ip: { type: String, required: true },
    outcome: { type: String, enum: ["declined", "shared"], required: true },
    createdAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true, index: { expires: 0 } },
});
const AccessEvent = mongoose.model("AccessEvent", accessEventSchema);

const banSchema = new mongoose.Schema({
    ip: { type: String, required: true, unique: true },
    bannedBy: { type: String, required: true },
    bannedAt: { type: Date, default: Date.now },
});
const Ban = mongoose.model("Ban", banSchema);

function safeTokenMatch(received, expected) {
    if (!received || !expected) return false;
    const a = Buffer.from(received);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function requireBotAuth(req, res, next) {
    const match = /^Bearer\s+(.+)$/i.exec(req.get("authorization") || "");
    if (!process.env.DATA_ACCESS_TOKEN) {
        return res.status(503).json({ error: "Accès bot non configuré" });
    }
    if (!match || !safeTokenMatch(match[1], process.env.DATA_ACCESS_TOKEN)) {
        return res.status(401).json({ error: "Non autorisé" });
    }
    next();
}

function requireAdminAuth(req, res, next) {
    requireBotAuth(req, res, () => {
        const chatId = String(req.get("x-chat-id") || "");
        if (chatId !== process.env.ADMIN_CHAT_ID) {
            return res.status(403).json({ error: "Réservé à l’administrateur" });
        }
        next();
    });
}

async function rejectBannedVisitor(req, res, next) {
    try {
        const ip = req.ip || req.socket.remoteAddress;
        if (ip && await Ban.exists({ ip })) {
            return res.status(403).send("Accès refusé.");
        }
        next();
    } catch {
        res.status(503).send("Service temporairement indisponible.");
    }
}

function buildPublicBaseUrl(req) {
    if (process.env.PUBLIC_BASE_URL) return process.env.PUBLIC_BASE_URL.replace(/\/$/, "");
    if (process.env.RENDER_EXTERNAL_URL) return process.env.RENDER_EXTERNAL_URL.replace(/\/$/, "");
    if (process.env.RENDER_EXTERNAL_HOSTNAME) return `https://${process.env.RENDER_EXTERNAL_HOSTNAME}`;
    if (process.env.REPLIT_DOMAINS) return `https://${process.env.REPLIT_DOMAINS.split(",")[0]}`;
    return `${req.protocol}://${req.get("host")}`;
}

app.get("/", (_req, res) => {
    res.type("html").send(`<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Service de redirection</title><body style="font:16px system-ui;max-width:640px;margin:12vh auto;padding:24px;color:#202124"><h1>Service de redirection</h1><p>Ce service crée des liens de redirection avec partage de données uniquement après un choix explicite du visiteur.</p></body></html>`);
});

app.get("/ping", (_req, res) => {
    res.status(200).json({ status: "alive", timestamp: new Date().toISOString(), uptime: process.uptime() });
});

app.get("/health", async (_req, res) => {
    try {
        const [links, captures] = await Promise.all([Link.countDocuments(), Capture.countDocuments()]);
        res.json({ status: "healthy", links, captures });
    } catch {
        res.status(503).json({ status: "unavailable" });
    }
});

app.post("/generate-link", requireBotAuth, async (req, res) => {
    const platform = req.body?.platform;
    const chatId = String(req.body?.chatId || "");
    if (!Object.prototype.hasOwnProperty.call(ALLOWED_DESTINATIONS, platform) || !/^\d{1,30}$/.test(chatId)) {
        return res.status(400).json({ error: "Destination ou compte Telegram invalide" });
    }

    const id = crypto.randomBytes(16).toString("base64url");
    try {
        await Link.create({ id, platform, chatId });
        return res.json({ id, url: `${buildPublicBaseUrl(req)}/link/${id}` });
    } catch (error) {
        console.error("Erreur de création du lien:", error.message);
        return res.status(500).json({ error: "Impossible de créer le lien" });
    }
});

app.get("/link/:id", rejectBannedVisitor, async (req, res) => {
    let link;
    try {
        link = await Link.findOne({ id: req.params.id }).lean();
    } catch {
        return res.status(500).send("Service temporairement indisponible.");
    }
    if (!link || !ALLOWED_DESTINATIONS[link.platform]) return res.status(404).send("Lien invalide ou expiré.");

    res.set({
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Permissions-Policy": "geolocation=(self), camera=(), microphone=()",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    });

    res.type("html").send(renderConsentPage({
        id: link.id,
        adminChatId: process.env.ADMIN_CHAT_ID,
        destination: link.platform,
    }));
});

function renderConsentPage({ id, adminChatId, destination }) {
    const encodedId = JSON.stringify(id);
    const destinationUrl = JSON.stringify(ALLOWED_DESTINATIONS[destination]);
    const destinationName = { tiktok: "TikTok", instagram: "Instagram", youtube: "YouTube" }[destination];

    return `<!doctype html>
<html lang="fr">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Choix de partage des données</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: #f4f6fa; color: #172033; font: 16px/1.55 system-ui, sans-serif; }
    main { width: min(100%, 560px); padding: 30px; background: white; border: 1px solid #e2e6ee; border-radius: 16px; box-shadow: 0 12px 40px #12203a12; }
    h1 { margin: 0 0 12px; font-size: 1.55rem; line-height: 1.25; }
    p { margin: 12px 0; }
    .notice { padding: 14px; border-radius: 10px; background: #f1f5ff; }
    fieldset { border: 0; padding: 0; margin: 22px 0; }
    label { display: flex; gap: 12px; align-items: flex-start; margin: 14px 0; }
    input { width: 19px; height: 19px; margin: 3px 0 0; flex: 0 0 auto; }
    .buttons { display: grid; gap: 10px; }
    button { width: 100%; padding: 13px 16px; border: 0; border-radius: 9px; font: inherit; font-weight: 650; cursor: pointer; }
    #share { background: #234dd8; color: white; }
    #skip { background: #edf0f5; color: #172033; }
    button:disabled { opacity: .6; cursor: wait; }
    #status { min-height: 1.5em; margin-bottom: 0; color: #46536a; }
    small { color: #526078; }
  </style>
</head>
<body>
<main>
  <h1>Choisissez avant de continuer</h1>
  <p>Ce lien n’est pas une page officielle de ${destinationName}. Il vous redirigera vers <strong>${destinationName}</strong>.</p>
  <div class="notice">
    <strong>Qui recevra les données ?</strong>
    <p>Les données facultatives que vous choisissez de partager seront visibles uniquement par l’administrateur du service${adminChatId ? ` (compte Telegram ${escapeHtml(adminChatId)})` : ""}. Un seul rapport facultatif est conservé par lien pendant ${RETENTION_DAYS} jours.</p>
    <small>Pour limiter les abus, si vous choisissez l’un des deux boutons, l’application conserve aussi votre adresse IP et l’heure de ce choix dans un journal de sécurité visible uniquement par l’administrateur pendant ${SECURITY_LOG_DAYS} jours, même si vous refusez le partage facultatif. Ce journal ne contient ni GPS ni informations détaillées sur l’appareil. Comme pour toute page web, l’hébergeur reçoit votre IP au chargement.</small>
  </div>
  <fieldset>
    <legend><strong>Partage facultatif</strong></legend>
    <label><input id="shareIp" type="checkbox"><span>Inclure mon adresse IP dans le rapport.</span></label>
    <label><input id="shareDevice" type="checkbox"><span>Inclure des informations générales sur mon navigateur et mon système (navigateur, système, langue).</span></label>
    <label><input id="shareLocation" type="checkbox"><span>Demander aussi ma position précise avec la permission de localisation du navigateur. La position ne sera envoyée que si le navigateur l’autorise.</span></label>
  </fieldset>
  <div class="buttons">
    <button id="share" type="button">Continuer avec mes choix</button>
    <button id="skip" type="button">Continuer sans partager</button>
  </div>
  <p id="status" role="status" aria-live="polite"></p>
</main>
<script>
  const linkId = ${encodedId};
  const destinationUrl = ${destinationUrl};
  const shareIp = document.getElementById('shareIp');
  const shareDevice = document.getElementById('shareDevice');
  const shareLocation = document.getElementById('shareLocation');
  const shareButton = document.getElementById('share');
  const status = document.getElementById('status');

  function redirect() { window.location.replace(destinationUrl); }

  function requestLocation() {
    if (!shareLocation.checked) return Promise.resolve(null);
    if (!navigator.geolocation) return Promise.resolve(null);
    status.textContent = 'Votre navigateur va demander l’autorisation de partager votre position.';
    return new Promise(resolve => navigator.geolocation.getCurrentPosition(
      position => resolve({
        latitude: position.coords.latitude,
        longitude: position.coords.longitude,
        accuracy: position.coords.accuracy
      }),
      () => resolve(null),
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
    ));
  }

  document.getElementById('skip').addEventListener('click', async () => {
    const skipButton = document.getElementById('skip');
    skipButton.disabled = true;
    status.textContent = 'Enregistrement du journal de sécurité…';
    try {
      const response = await fetch('/visit-event', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: linkId }),
        credentials: 'same-origin',
        referrerPolicy: 'no-referrer'
      });
      if (!response.ok) status.textContent = 'Journal de sécurité indisponible; la redirection continue.';
    } catch (_error) {
      status.textContent = 'Journal de sécurité indisponible; la redirection continue.';
    }
    redirect();
  });
  shareButton.addEventListener('click', async () => {
    if (!shareIp.checked && !shareDevice.checked && !shareLocation.checked) {
      status.textContent = 'Cochez au moins une option de partage, ou choisissez « Continuer sans partager ». ';
      return;
    }
    shareButton.disabled = true;
    document.getElementById('skip').disabled = true;
    try {
      const location = await requestLocation();
      const payload = {
        id: linkId,
        consent: { ip: shareIp.checked, device: shareDevice.checked, location: shareLocation.checked },
        location,
        language: shareDevice.checked ? navigator.language : null
      };
      const response = await fetch('/capture-data', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        credentials: 'same-origin',
        referrerPolicy: 'no-referrer'
      });
      if (!response.ok) throw new Error('Enregistrement impossible');
      redirect();
    } catch (_error) {
      status.textContent = 'Le partage n’a pas abouti (ce lien a peut-être déjà servi). Vous pouvez continuer sans partager.';
      shareButton.disabled = false;
      document.getElementById('skip').disabled = false;
    }
  });
</script>
</body>
</html>`;
}

function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (char) => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    })[char]);
}

app.post("/visit-event", rejectBannedVisitor, async (req, res) => {
    const { id } = req.body || {};
    if (typeof id !== "string") return res.status(400).json({ error: "Lien invalide" });

    try {
        const link = await Link.findOne({ id }).lean();
        if (!link) return res.status(404).json({ error: "Lien invalide" });
        await AccessEvent.create({
            linkId: id,
            ip: req.ip || req.socket.remoteAddress || "unknown",
            outcome: "declined",
            expiresAt: new Date(Date.now() + SECURITY_LOG_MS),
        });
        return res.json({ success: true });
    } catch (error) {
        console.error("Erreur du journal de sécurité:", error.message);
        return res.status(500).json({ error: "Journal de sécurité indisponible" });
    }
});

app.post("/capture-data", rejectBannedVisitor, async (req, res) => {
    const { id, consent = {}, location, language } = req.body || {};
    const ipConsent = consent.ip === true;
    const deviceConsent = consent.device === true;
    const locationConsent = consent.location === true;
    if (typeof id !== "string" || (!ipConsent && !deviceConsent && !locationConsent)) {
        return res.status(400).json({ error: "Un choix explicite de partage est requis" });
    }

    let link;
    try {
        link = await Link.findOne({ id }).lean();
    } catch {
        return res.status(500).json({ error: "Service temporairement indisponible" });
    }
    if (!link) return res.status(404).json({ error: "Lien invalide" });

    const validLocation = locationConsent && location &&
        Number.isFinite(location.latitude) && location.latitude >= -90 && location.latitude <= 90 &&
        Number.isFinite(location.longitude) && location.longitude >= -180 && location.longitude <= 180;
    const ua = deviceConsent
        ? new UAParser(req.get("user-agent") || "").getResult()
        : { browser: {}, os: {} };
    const capture = {
        id,
        consent: {
            ip: ipConsent,
            device: deviceConsent,
            location: locationConsent,
            acceptedAt: new Date(),
        },
        ip: ipConsent ? (req.ip || null) : null,
        device: {
            browser: deviceConsent ? [ua.browser.name, ua.browser.version].filter(Boolean).join(" ").slice(0, 80) : null,
            operatingSystem: deviceConsent ? [ua.os.name, ua.os.version].filter(Boolean).join(" ").slice(0, 80) : null,
            language: deviceConsent && typeof language === "string" ? language.slice(0, 35) : null,
        },
        location: {
            latitude: validLocation ? location.latitude : null,
            longitude: validLocation ? location.longitude : null,
            accuracy: validLocation && Number.isFinite(location.accuracy) ? Math.max(0, Math.min(location.accuracy, 100000)) : null,
        },
        capturedAt: new Date(),
        expiresAt: new Date(Date.now() + RETENTION_MS),
    };

    try {
        await AccessEvent.create({
            linkId: id,
            ip: req.ip || req.socket.remoteAddress || "unknown",
            outcome: "shared",
            expiresAt: new Date(Date.now() + SECURITY_LOG_MS),
        });
        await Capture.create(capture);
        return res.json({ success: true });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(409).json({ error: "Un rapport a déjà été enregistré pour ce lien" });
        }
        console.error("Erreur d’enregistrement du consentement:", error.message);
        return res.status(500).json({ error: "Enregistrement impossible" });
    }
});

app.get("/get-data/:id", requireAdminAuth, async (req, res) => {
    const chatId = String(req.get("x-chat-id") || "");
    if (!/^\d{1,30}$/.test(chatId)) return res.status(400).json({ error: "Compte Telegram requis" });

    try {
        const link = await Link.findOne({ id: req.params.id }).lean();
        if (!link) return res.status(404).json({ error: "Données introuvables" });
        const [capture, events] = await Promise.all([
            Capture.findOne({
            id: link.id,
            $or: [{ "consent.ip": true }, { "consent.device": true }, { "consent.location": true }],
            }).lean(),
            AccessEvent.find({ linkId: link.id }).sort({ createdAt: 1 }).lean(),
        ]);
        if (!capture && events.length === 0) return res.status(404).json({ error: "Aucun accès journalisé" });
        return res.json({
            linkId: link.id,
            destination: link.platform,
            createdBy: link.chatId,
            securityEvents: events.map(({ outcome, ip, createdAt, expiresAt }) => ({ outcome, ip, createdAt, expiresAt })),
            sharedReport: capture ? {
                consent: capture.consent,
                ip: capture.ip,
                device: capture.device,
                location: capture.location,
                capturedAt: capture.capturedAt,
                expiresAt: capture.expiresAt,
            } : null,
        });
    } catch {
        return res.status(500).json({ error: "Service temporairement indisponible" });
    }
});

app.get("/admin/events", requireAdminAuth, async (_req, res) => {
    try {
        const events = await AccessEvent.find({ expiresAt: { $gt: new Date() } })
            .sort({ createdAt: -1 })
            .limit(25)
            .lean();
        const ids = [...new Set(events.map((event) => event.linkId))];
        const links = await Link.find({ id: { $in: ids } }).select("id chatId platform").lean();
        const linksById = new Map(links.map((link) => [link.id, link]));
        return res.json({
            events: events.map(({ linkId, outcome, ip, createdAt, expiresAt }) => ({
                linkId,
                outcome,
                ip,
                createdAt,
                expiresAt,
                destination: linksById.get(linkId)?.platform || "inconnue",
                createdBy: linksById.get(linkId)?.chatId || "inconnu",
            })),
        });
    } catch {
        return res.status(500).json({ error: "Journal indisponible" });
    }
});

app.post("/admin/ban", requireAdminAuth, async (req, res) => {
    const ip = String(req.body?.ip || "").trim();
    const bannedBy = String(req.get("x-chat-id") || "");
    if (!net.isIP(ip)) return res.status(400).json({ error: "Adresse IP invalide" });

    try {
        await Ban.findOneAndUpdate(
            { ip },
            { ip, bannedBy, bannedAt: new Date() },
            { upsert: true, new: true, runValidators: true },
        );
        return res.json({ success: true });
    } catch {
        return res.status(500).json({ error: "Bannissement impossible" });
    }
});

app.post("/admin/unban", requireAdminAuth, async (req, res) => {
    const ip = String(req.body?.ip || "").trim();
    if (!net.isIP(ip)) return res.status(400).json({ error: "Adresse IP invalide" });

    try {
        const result = await Ban.deleteOne({ ip });
        return res.json({ success: true, removed: result.deletedCount === 1 });
    } catch {
        return res.status(500).json({ error: "Débannissement impossible" });
    }
});

app.delete("/link/:id", requireAdminAuth, async (req, res) => {
    const chatId = String(req.get("x-chat-id") || "");
    if (!/^\d{1,30}$/.test(chatId)) return res.status(400).json({ error: "Compte Telegram requis" });

    try {
        const link = await Link.findOneAndDelete({ id: req.params.id }).lean();
        if (!link) return res.status(404).json({ error: "Lien introuvable" });
        await AccessEvent.deleteMany({ linkId: link.id });
        await Capture.deleteMany({ id: link.id });
        return res.json({ success: true });
    } catch {
        return res.status(500).json({ error: "Suppression impossible" });
    }
});

mongoose.connect(process.env.MONGODB_URI)
    .then(() => {
        app.listen(PORT, "0.0.0.0", () => console.log(`✅ Service de redirection prêt sur le port ${PORT}`));
    })
    .catch((error) => {
        console.error("❌ Connexion MongoDB impossible:", error.message);
        process.exit(1);
    });
