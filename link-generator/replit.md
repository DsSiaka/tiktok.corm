# Service de redirection avec partage facultatif

Application Node.js composée d’un serveur Express, d’un bot Telegram et de MongoDB. Le bot crée des liens qui redirigent vers TikTok, Instagram ou YouTube après avoir présenté au visiteur un avis de confidentialité.

## Choix du visiteur

- Le visiteur peut continuer sans partager les données facultatives.
- L’adresse IP, les informations générales sur le navigateur et le système, et la position ont des choix distincts.
- La position précise est facultative et demandée uniquement après le clic du visiteur et l’accord du navigateur.
- Pour prévenir les abus, l’IP et l’heure de chaque choix de continuer sont inscrites dans un journal consultable uniquement par l’administrateur pendant 7 jours, même si le visiteur refuse les données facultatives. Ce journal ne contient ni GPS ni détails d’appareil.
- Aucune caméra, aucun microphone, aucune photo et aucun relevé silencieux ne sont utilisés.
- Les rapports facultatifs expirent après 30 jours et les journaux de sécurité après 7 jours. Les deux sont réservés à `ADMIN_CHAT_ID`.
- L’hébergeur reçoit l’adresse IP dès l’ouverture d’une page web.

## Configuration

Définir ces variables d’environnement avant le démarrage:

- `TELEGRAM_BOT_TOKEN`
- `DATA_ACCESS_TOKEN` (un secret long et aléatoire, identique pour le serveur et le bot)
- `ADMIN_CHAT_ID` (identifiant numérique du compte Telegram privé de l’administrateur)
- `MONGODB_URI`
- `PUBLIC_BASE_URL` (URL HTTPS publique, ou une variable d’hébergement reconnue telle que `RENDER_EXTERNAL_URL`)
- `PORT` (facultatif; 5000 par défaut)

Pour obtenir l’identifiant numérique du compte administrateur, lancer `npm run bot`, envoyer `/id` au bot en message privé, puis renseigner cette valeur dans `ADMIN_CHAT_ID`. Le serveur refuse de démarrer si cette configuration manque. Lancer ensuite avec `npm start`. Les pages de consentement et l’API de rapports nécessitent une URL HTTPS publique pour que la permission de localisation du navigateur fonctionne.

## API interne

- `POST /generate-link`: protégé par `DATA_ACCESS_TOKEN`; crée un lien associé à un compte Telegram.
- `POST /visit-event`: consigne le choix de continuer sans partage, avec l’IP et l’heure, pour la prévention des abus.
- `POST /capture-data`: n’enregistre que les champs facultatifs cochés par le visiteur.
- `GET /get-data/:id` et `GET /admin/events`: protégés par `DATA_ACCESS_TOKEN` et réservés à `ADMIN_CHAT_ID`.
- `/ban [IP]` et `/unban [IP]`: bloquent ou débloquent l’accès depuis une adresse IP.
- `/delete [ID]`: supprime les données et journaux puis désactive le lien.
- `GET /ping` et `GET /health`: état du service.
