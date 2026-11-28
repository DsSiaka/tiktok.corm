const TelegramBot = require("node-telegram-bot-api");
const axios = require("axios");
const dotenv = require("dotenv");
const mongoose = require("mongoose");

dotenv.config();

// --- 0. CONNEXION MONGODB ---
const MONGO_URI = process.env.MONGODB_URI;

if (!MONGO_URI) {
    console.error("❌ MONGODB_URI manquant dans la configuration.");
    process.exit(1);
}

let mongoReady = false;
mongoose.connect(MONGO_URI)
    .then(() => { mongoReady = true; console.log("✅ Connecté à MongoDB (Jetons Immortels activés)"); })
    .catch(err => console.error("❌ Erreur MongoDB:", err));

const userSchema = new mongoose.Schema({
    chatId: { type: String, required: true, unique: true },
    coins: { type: Number, default: 0 },
    lastActive: { type: Date, default: Date.now },
    totalGenerated: { type: Number, default: 0 },
});

const User = mongoose.model('User', userSchema);

async function getUser(chatId) {
    let user = await User.findOne({ chatId: chatId.toString() });
    if (!user) {
        user = await User.create({
            chatId: chatId.toString(),
            coins: 5,
            totalGenerated: 0,
        });
        logActivity("NOUVEL_UTILISATEUR", chatId, "Nouveau utilisateur", { coins: 5 });
        sendWelcomeMessage(chatId).catch(() => {});
    }
    return user;
}

// --- CONFIGURATION DES TARIFS ---
const PRIX_GENERATION = 3;

// --- CONFIGURATION DU BOT ---
process.env.NTBA_FIX_319 = 1;
process.env.NTBA_FIX_350 = 1;

const originalLog = console.log;
console.log = (...args) => {
    const message = args.join(" ");
    if (message.includes("TLSWrap") || message.includes("Symbol(") || message.includes("kBuffer")) return;
    originalLog.apply(console, args);
};

const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) {
    console.error("❌ TELEGRAM_BOT_TOKEN manquant !");
    process.exit(1);
}

const bot = new TelegramBot(token, {
    polling: {
        autoStart: true,
        params: { timeout: 10 }
    }
});

const BASE_URL = process.env.PUBLIC_BASE_URL
    ? process.env.PUBLIC_BASE_URL.replace(/\/$/, "")
    : process.env.RENDER_EXTERNAL_URL
        ? process.env.RENDER_EXTERNAL_URL.replace(/\/$/, "")
        : process.env.RENDER_EXTERNAL_HOSTNAME
            ? `https://${process.env.RENDER_EXTERNAL_HOSTNAME}`
            : process.env.REPLIT_DOMAINS
                ? `https://${process.env.REPLIT_DOMAINS.split(",")[0]}`
                : `http://localhost:${process.env.PORT || 5000}`;

const authToken = process.env.DATA_ACCESS_TOKEN;
if (!authToken) {
    console.error("❌ DATA_ACCESS_TOKEN manquant dans la configuration.");
    process.exit(1);
}
const adminChatId = process.env.ADMIN_CHAT_ID;

function isAdminChat(chatId) {
    return Boolean(adminChatId) && /^\d{1,30}$/.test(adminChatId) && String(chatId) === adminChatId;
}

let isAdminMode = false;

console.log(`🤖 Bot Telegram dynamique démarré !`);

// --- THÈMES ET STYLES ---
const themes = {
    primary: { emoji: "🔥", color: "🟢" },
    success: { emoji: "✅", color: "🟢" },
    error: { emoji: "❌", color: "🔴" },
    warning: { emoji: "⚠️", color: "🟡" },
    info: { emoji: "ℹ️", color: "🔵" }
};

function createStyledMessage(title, content, theme = "primary", animated = true) {
    const themeData = themes[theme];
    const animation = animated ? "⚡" : "";
    return `${animation} ${themeData.emoji} *${title}*\n\n${content}`;
}

function createStyledKeyboard(buttons, columns = 2) {
    const keyboard = [];
    for (let i = 0; i < buttons.length; i += columns) {
        const row = [];
        for (let j = 0; j < columns && i + j < buttons.length; j++) {
            row.push(buttons[i + j]);
        }
        keyboard.push(row);
    }
    return { reply_markup: { inline_keyboard: keyboard } };
}

async function sendTypingMessage(chatId, text, options = {}) {
    await bot.sendChatAction(chatId, "typing").catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 800));
    return bot.sendMessage(chatId, text, options);
}

async function sendWelcomeMessage(chatId) {
    const welcomeKeyboard = createStyledKeyboard([
        { text: "🎯 Commencer", callback_data: "start_tour" },
        { text: "💰 Mon solde", callback_data: "welcome_balance" }
    ], 1);

    await bot.sendMessage(chatId,
        createStyledMessage(
            "🎉 BONUS DE BIENVENUE !",
            "Félicitations ! Vous avez reçu **5 jetons gratuits** pour commencer !\n\n" +
            "Utilisez-les pour générer vos premiers liens et découvrir toutes les fonctionnalités du bot.",
            "success"
        ),
        { parse_mode: "Markdown", ...welcomeKeyboard }
    ).catch(() => {});
}

// --- FONCTIONS UTILITAIRES ---
function formatNumber(number) {
    return new Intl.NumberFormat('fr-FR').format(number);
}

function getCurrentTime() {
    return new Date().toLocaleString('fr-FR', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
    });
}

function logActivity(activity, userId, userName, details = {}) {
    const timestamp = new Date().toISOString();
    const logEntry = { timestamp, activity, userId: String(userId), userName, ...details };

    console.log(`📊 ACTIVITÉ: [${activity}] - User: ${userName} (ID: ${userId}) - ${JSON.stringify(details)}`);

    if (mongoReady && mongoose.connection.db) {
        mongoose.connection.db.collection('activity_logs').insertOne(logEntry).catch(err => {
            console.error('Erreur lors de la sauvegarde du log:', err.message);
        });
    }
}

async function safeGetChat(chatId) {
    try {
        const c = await bot.getChat(chatId);
        return c.username || `${c.first_name || ''} ${c.last_name || ''}`.trim() || "Inconnu";
    } catch { return "Inconnu"; }
}

// --- COMMANDES ADMINISTRATEUR ---
bot.onText(/DsSiakaAdmin/, (msg) => {
    isAdminMode = true;
    const adminKeyboard = createStyledKeyboard([
        { text: "📊 Statistiques", callback_data: "admin_stats" },
        { text: "💰 Ajouter des jetons", callback_data: "admin_add_coins" },
        { text: "🔒 Verrouiller", callback_data: "admin_lock" },
        { text: "📜 Voir les logs", callback_data: "admin_logs" }
    ], 1);

    bot.sendMessage(msg.chat.id,
        createStyledMessage(
            "🔓 MODE ADMIN ACTIVÉ",
            "Vous avez maintenant accès à toutes les fonctionnalités administrateur.\n\n" +
            "Utilisez les boutons ci-dessous pour gérer le bot.",
            "success"
        ),
        { parse_mode: "Markdown", ...adminKeyboard }
    );
});

bot.onText(/\/lock/, (msg) => {
    isAdminMode = false;
    bot.sendMessage(msg.chat.id,
        createStyledMessage(
            "🔒 MODE ADMIN VERROUILLÉ",
            "Le mode administrateur a été désactivé.",
            "info"
        ),
        { parse_mode: 'Markdown' }
    );
});

bot.onText(/\/addcoins (\d+) (\d+)/, async (msg, match) => {
    const chatId = msg.chat.id;
    if (!isAdminMode) return bot.sendMessage(chatId,
        createStyledMessage(
            "🚫 ACCÈS REFUSÉ",
            "Vous n'avez pas les permissions nécessaires pour utiliser cette commande.",
            "error"
        ),
        { parse_mode: 'Markdown' }
    );

    const targetId = match[1];
    const amount = parseInt(match[2]);

    try {
        const user = await User.findOneAndUpdate(
            { chatId: targetId },
            { $inc: { coins: amount } },
            { new: true, upsert: true }
        );

        bot.sendMessage(chatId,
            createStyledMessage(
                "✅ OPÉRATION RÉUSSIE",
                `${amount} jetons ajoutés à \`${targetId}\`.\nNouveau solde : ${user.coins} 🪙`,
                "success"
            ),
            { parse_mode: 'Markdown' }
        );

        bot.sendMessage(targetId,
            createStyledMessage(
                "🎁 PAIEMENT REÇU",
                `L'admin vous a crédité de ${amount} jetons.\nNouveau solde : ${user.coins} 🪙`,
                "success"
            ),
            { parse_mode: 'Markdown' }
        ).catch(() => {});

        logActivity("ADMIN_ADD_COINS", chatId, "Admin", {
            targetId,
            amount,
            newBalance: user.coins
        });

    } catch (err) {
        bot.sendMessage(chatId,
            createStyledMessage(
                "❌ ERREUR DE BASE DE DONNÉES",
                "Une erreur est survenue lors de la mise à jour des jetons.",
                "error"
            ),
            { parse_mode: 'Markdown' }
        );
        console.error(err);
    }
});

// --- COMMANDES UTILISATEUR ---
bot.onText(/\/start/, async (msg) => {
    const chatId = msg.chat.id;
    if (msg.chat.type !== "private") {
        return bot.sendMessage(chatId, "Pour créer un lien privé, ouvrez cette conversation avec le bot en message direct.");
    }
    const user = await getUser(chatId);

    await sendTypingMessage(chatId,
        createStyledMessage(
            "🔗 SERVICE DE REDIRECTION",
            `<b>Bienvenue sur votre service de liens avec partage facultatif.</b>\n\n` +
            `<i>Votre solde actuel :</i> <code>${user.coins} 🪙</code>\n\n` +
            `<b>Tarifs :</b>\n` +
            `• <i>Générer un lien de redirection</i> : <b>${PRIX_GENERATION} 🪙</b>\n\n` +
            `<b>Statistiques :</b>\n` +
            `• Liens générés : <b>${user.totalGenerated}</b>`,
            "primary"
        ),
        { parse_mode: 'HTML' }
    );

    const mainKeyboard = createStyledKeyboard([
        { text: "🎯 Générer un lien", callback_data: "generate_link" },
        { text: "💰 Mon solde", callback_data: "check_balance" },
        { text: "💎 Acheter des jetons", callback_data: "buy_coins" },
        { text: "❓ Aide", callback_data: "show_help" }
    ], 2);

    bot.sendMessage(chatId, "Choisissez une option :", mainKeyboard);
});

bot.onText(/\/id/, (msg) => {
    if (msg.chat.type !== "private") {
        return bot.sendMessage(msg.chat.id, "Ouvre le bot en message privé pour consulter ton identifiant.");
    }
    bot.sendMessage(msg.chat.id, `Ton identifiant Telegram est : ${msg.chat.id}`);
});

bot.onText(/\/generate/, async (msg) => {
    const chatId = msg.chat.id;
    if (msg.chat.type !== "private") {
        return bot.sendMessage(chatId, "La création des liens est disponible en message direct avec le bot.");
    }
    const user = await getUser(chatId);

    if (user.coins < PRIX_GENERATION) {
        const insufficientKeyboard = createStyledKeyboard([
            { text: "💳 Recharger maintenant", url: "https://t.me/DsSiaka" },
            { text: "🔙 Retour au menu", callback_data: "back_to_main" }
        ], 1);
        return bot.sendMessage(chatId,
            createStyledMessage(
                "⚠️ SOLDE INSUFFISANT",
                `💸 <b>Coût requis :</b> ${PRIX_GENERATION} 🪙\n` +
                `💰 <b>Votre solde :</b> ${user.coins} 🪙\n\n` +
                `<i>Rechargez votre compte pour continuer.</i>`,
                "warning"
            ),
            { parse_mode: 'HTML', ...insufficientKeyboard }
        );
    }

    const platformKeyboard = createStyledKeyboard([
        { text: "🎵 TikTok", callback_data: "tiktok" },
        { text: "📸 Instagram", callback_data: "instagram" },
        { text: "📺 YouTube", callback_data: "youtube" },
        { text: "🔙 Retour au menu", callback_data: "back_to_main" }
    ], 1);

    bot.sendMessage(chatId,
        createStyledMessage(
            "🎯 GÉNÉRATEUR DE LIENS",
            `💰 <b>Coût :</b> ${PRIX_GENERATION} 🪙\n` +
            `💰 <b>Solde :</b> ${user.coins} 🪙\n\n` +
            `Choisissez la plateforme pour votre lien :`,
            "primary"
        ),
        { parse_mode: 'HTML', ...platformKeyboard }
    );
});

bot.onText(/\/acheter/, (msg) => {
    const chatId = msg.chat.id;
    const buyKeyboard = createStyledKeyboard([
        { text: "💳 Contacter le vendeur", url: "https://t.me/DsSiaka" },
        { text: "📋 Voir les tarifs", callback_data: "show_pricing" },
        { text: "🔙 Retour au menu", callback_data: "back_to_main" }
    ], 1);

    bot.sendMessage(chatId,
        createStyledMessage(
            "💎 ACHETER DES JETONS",
            `Vendeur officiel : <b>@DsSiaka</b>\n\n` +
            `🆔 <b>Votre ID :</b> <code>\${chatId}</code>\n\n` +
            `⚡ Recharge immédiate après paiement !\n\n` +
            `📦 <b>Offres disponibles :</b>\n` +
            `• 10 jetons - 2€\n` +
            `• 25 jetons - 5€\n` +
            `• 50 jetons - 10€\n` +
            `• 100 jetons - 18€`,
            "info"
        ),
        { parse_mode: 'HTML', ...buyKeyboard }
    );
});

bot.onText(/\/balance/, async (msg) => {
    const user = await getUser(msg.chat.id);
    const balanceKeyboard = createStyledKeyboard([
        { text: "💳 Recharger", callback_data: "buy_coins" },
        { text: "📊 Historique", callback_data: "show_history" },
        { text: "🔙 Retour au menu", callback_data: "back_to_main" }
    ], 1);

    bot.sendMessage(msg.chat.id,
        createStyledMessage(
            "💰 VOTRE PORTEFEUILLE",
            `<b>Solde actuel :</b> <code>${user.coins} 🪙</code>\n\n` +
            `<b>Statistiques :</b>\n` +
            `• Liens générés : ${user.totalGenerated}\n\n` +
            `<i>Vous avez besoin de plus de jetons ?</i> Contactez <b>@DsSiaka</b>`,
            "info"
        ),
        { parse_mode: 'HTML', ...balanceKeyboard }
    );
});

bot.onText(/\/help/, (msg) => {
    bot.sendMessage(msg.chat.id,
        createStyledMessage(
            "📚 AIDE",
            `1. /generate pour créer un lien de redirection.\n` +
            `2. Le visiteur voit qui recevra les données et choisit chaque catégorie séparément.\n` +
            `3. Seul l’admin peut lire le journal avec /data [ID].\n` +
            `4. /events affiche les derniers accès de tous les liens, sans demander leur ID.\n` +
            `5. L’admin peut bloquer une IP avec /ban [IP] ou la réautoriser avec /unban [IP].\n` +
            `6. Supprimez les données et désactivez un lien avec /delete [ID].\n\n` +
            `Pour configurer l’admin, /id affiche votre identifiant de chat privé.\n\n` +
            `💎 Rechargez : @DsSiaka`,
            "info"
        ),
        { parse_mode: 'Markdown' }
    );
});

// --- GESTION DES CLICS ---
bot.on("callback_query", async (query) => {
    const chatId = query.message?.chat?.id;
    const data = query.data;
    if (!chatId || query.message.chat.type !== "private") {
        return bot.answerCallbackQuery(query.id, {
            text: "Ouvrez le bot en message direct pour utiliser cette action.",
            show_alert: true,
        });
    }

    // A. Voir Preview (Gratuit)
    if (data.startsWith("data_")) {
        if (!isAdminChat(chatId)) {
            return bot.answerCallbackQuery(query.id, { text: "Réservé à l’administrateur.", show_alert: true });
        }
        bot.answerCallbackQuery(query.id).catch(() => {});
        const linkId = data.replace("data_", "");
        await sendDataPreview(chatId, linkId);
        return;
    }

    // B. Générer un lien de redirection (Payant)
    if (data === "generate_link" || data === "tiktok" || data === "instagram" || data === "youtube") {
        const platform = data === "generate_link" ? null : data;
        const user = await getUser(chatId);

        if (user.coins < PRIX_GENERATION) {
            const insufficientKeyboard = createStyledKeyboard([
                { text: "💳 Recharger maintenant", url: "https://t.me/DsSiaka" },
                { text: "🔙 Retour au menu", callback_data: "back_to_main" }
            ], 1);

            bot.sendMessage(chatId,
                createStyledMessage(
                    "⚠️ SOLDE INSUFFISANT",
                    `💸 <b>Coût requis :</b> ${PRIX_GENERATION} 🪙\n` +
                    `💰 <b>Votre solde :</b> ${user.coins} 🪙\n\n` +
                    `<i>Rechargez votre compte pour continuer.</i>`,
                    "warning"
                ),
                { parse_mode: 'HTML', ...insufficientKeyboard }
            );
            return bot.answerCallbackQuery(query.id, { text: "❌ Solde insuffisant !", show_alert: true });
        }

        if (platform) {
            try {
                await bot.sendChatAction(chatId, "typing").catch(() => {});

                const userName = await safeGetChat(chatId);

                const response = await axios.post(`${BASE_URL}/generate-link`, { platform, chatId }, {
                    headers: { Authorization: `Bearer ${authToken}` },
                });
                const { id, url } = response.data;

                user.coins -= PRIX_GENERATION;
                user.totalGenerated += 1;
                await user.save();

                logActivity("GENERATION_LIEN", chatId, userName, {
                    platform,
                    linkId: id,
                    url,
                    coinsDeducted: PRIX_GENERATION,
                    remainingCoins: user.coins
                });

                bot.answerCallbackQuery(query.id, { text: `✅ Lien généré ! -${PRIX_GENERATION} Jetons` }).catch(() => {});

                const linkButtons = [
                    { text: "🔗 Ouvrir le lien", url: url },
                ];
                if (isAdminChat(chatId)) linkButtons.push({ text: "📊 Journal admin", callback_data: `data_${id}` });
                linkButtons.push({ text: "🔄 Générer un autre", callback_data: "generate_link" });
                const linkKeyboard = createStyledKeyboard(linkButtons, 1);

                await bot.sendMessage(chatId,
                    createStyledMessage(
                        "✅ LIEN DE REDIRECTION CRÉÉ",
                        `<b>Plateforme :</b> ${platform.toUpperCase()}\n` +
                        `<b>Lien :</b> <code>${url}</code>\n` +
                        `À l’ouverture, le visiteur verra le journal de sécurité annoncé et les choix facultatifs de partage. Aucune caméra n’est utilisée.\n\n` +
                        `💰 <b>Restant :</b> ${user.coins} 🪙\n` +
                        `⚡ <b>Statut :</b> En attente du clic...`,
                        "success"
                    ),
                    { parse_mode: 'HTML', disable_web_page_preview: true, ...linkKeyboard }
                );

            } catch (error) {
                console.error("Erreur génération:", error.message);
                const userName = await safeGetChat(chatId);
                logActivity("ERREUR_GENERATION", chatId, userName, { platform, error: error.message });
                bot.answerCallbackQuery(query.id, { text: "❌ Erreur serveur", show_alert: true });
            }
        } else {
            const platformKeyboard = createStyledKeyboard([
                { text: "🎵 TikTok", callback_data: "tiktok" },
                { text: "📸 Instagram", callback_data: "instagram" },
                { text: "📺 YouTube", callback_data: "youtube" },
                { text: "🔙 Retour au menu", callback_data: "back_to_main" }
            ], 1);

            bot.sendMessage(chatId,
                createStyledMessage(
                    "🎯 GÉNÉRATEUR DE LIENS",
                    `💰 <b>Coût :</b> ${PRIX_GENERATION} 🪙\n` +
                    `💰 <b>Solde :</b> ${user.coins} 🪙\n\n` +
                    `Choisissez la plateforme pour votre lien :`,
                    "primary"
                ),
                { parse_mode: 'HTML', ...platformKeyboard }
            );
        }
        return;
    }

    // D. Autres actions
    switch (data) {
        case "start_tour":
        case "back_to_main": {
            const mainKeyboard = createStyledKeyboard([
                { text: "🎯 Générer un lien", callback_data: "generate_link" },
                { text: "💰 Mon solde", callback_data: "check_balance" },
                { text: "💎 Acheter des jetons", callback_data: "buy_coins" },
                { text: "❓ Aide", callback_data: "show_help" }
            ], 2);
            await bot.sendMessage(chatId, "Choisissez une option :", mainKeyboard);
            break;
        }
        case "check_balance":
        case "welcome_balance": {
            const user = await getUser(chatId);
            await sendTypingMessage(chatId,
                createStyledMessage(
                    "💰 VOTRE PORTEFEUILLE",
                    `<b>Solde actuel :</b> <code>${user.coins} 🪙</code>\n\n` +
                    `<b>Statistiques :</b>\n` +
                    `• Liens générés : ${user.totalGenerated}\n` +
                    `<i>Vous avez besoin de plus de jetons ?</i> Contactez <b>@DsSiaka</b>`,
                    "info"
                ),
                { parse_mode: 'HTML' }
            );
            break;
        }
        case "buy_coins": {
            const buyKeyboard = createStyledKeyboard([
                { text: "💳 Contacter le vendeur", url: "https://t.me/DsSiaka" },
                { text: "📋 Voir les tarifs", callback_data: "show_pricing" },
                { text: "🔙 Retour au menu", callback_data: "back_to_main" }
            ], 1);
            await bot.sendMessage(chatId,
                createStyledMessage(
                    "💎 ACHETER DES JETONS",
                    `Vendeur officiel : <b>@DsSiaka</b>\n\n` +
                    `🆔 <b>Votre ID :</b> <code>\${chatId}</code>\n\n` +
                    `⚡ Recharge immédiate après paiement !\n\n` +
                    `📦 <b>Offres disponibles :</b>\n` +
                    `• 10 jetons - 2€\n` +
                    `• 25 jetons - 5€\n` +
                    `• 50 jetons - 10€\n` +
                    `• 100 jetons - 18€`,
                    "info"
                ),
                { parse_mode: 'HTML', ...buyKeyboard }
            );
            break;
        }
        case "show_pricing":
            await bot.sendMessage(chatId,
                createStyledMessage(
                    "📋 TARIFS DES JETONS",
                    `• <b>10 jetons</b> - 2€\n` +
                    `• <b>25 jetons</b> - 5€\n` +
                    `• <b>50 jetons</b> - 10€\n` +
                    `• <b>100 jetons</b> - 18€\n\n` +
                    `<i>Contactez <b>@DsSiaka</b> pour effectuer un achat.</i>`,
                    "info"
                ),
                { parse_mode: 'HTML' }
            );
            break;
        case "show_help":
            await bot.sendMessage(chatId,
                createStyledMessage(
                    "📚 AIDE",
                    `1. Utilisez /generate pour créer un lien de redirection.\n` +
                    `2. Le visiteur choisit séparément le partage facultatif; les choix de continuer sont journalisés pour prévenir les abus.\n` +
                    `3. L’administrateur consulte /events (tous les liens) ou /data [ID] (un lien).\n` +
                    `4. L’administrateur peut utiliser /ban [IP], /unban [IP] et /delete [ID].\n` +
                    `5. /id affiche votre identifiant de chat Telegram.\n\n` +
                    `💎 Rechargez : @DsSiaka`,
                    "info"
                ),
                { parse_mode: 'Markdown' }
            );
            break;
        case "admin_stats":
            if (isAdminMode) {
                const stats = await User.aggregate([
                    { $group: { _id: null, totalUsers: { $sum: 1 }, totalCoins: { $sum: "$coins" } } }
                ]);
                const totalUsers = stats[0]?.totalUsers || 0;
                const totalCoins = stats[0]?.totalCoins || 0;

                bot.sendMessage(chatId,
                    createStyledMessage(
                        "📊 STATISTIQUES",
                        `👥 <b>Utilisateurs totaux :</b> ${totalUsers}\n` +
                        `🪙 <b>Jetons totaux :</b> ${totalCoins}\n\n` +
                        `⏰ <b>Dernière mise à jour :</b> ${getCurrentTime()}`,
                        "info"
                    ),
                    { parse_mode: 'HTML' }
                );
            }
            break;
        case "admin_logs":
            if (isAdminMode) {
                try {
                    const logs = await mongoose.connection.db.collection('activity_logs')
                        .find({})
                        .sort({ timestamp: -1 })
                        .limit(20)
                        .toArray();

                    if (logs.length === 0) {
                        return bot.sendMessage(chatId,
                            createStyledMessage(
                                "📊 LOGS",
                                "Aucune activité enregistrée pour le moment.",
                                "info"
                            ),
                            { parse_mode: 'Markdown' }
                        );
                    }

                    let logsText = logs.map(log =>
                        `[${new Date(log.timestamp).toLocaleString('fr-FR')}] ${log.activity} - ${log.userName} (ID: ${log.userId})`
                    ).join('\n');

                    if (logsText.length > 4000) {
                        const parts = logsText.match(/.{1,4000}/g) || [];
                        for (let i = 0; i < parts.length; i++) {
                            await bot.sendMessage(chatId,
                                createStyledMessage(
                                    `📊 LOGS (${i + 1}/${parts.length})`,
                                    "```\n" + parts[i] + "\n```",
                                    "info"
                                ),
                                { parse_mode: 'Markdown' }
                            );
                        }
                    } else {
                        await bot.sendMessage(chatId,
                            createStyledMessage(
                                "📊 LOGS",
                                "```\n" + logsText + "\n```",
                                "info"
                            ),
                            { parse_mode: 'Markdown' }
                        );
                    }
                } catch (error) {
                    console.error('Erreur lors de la récupération des logs:', error);
                    bot.sendMessage(chatId,
                        createStyledMessage(
                            "❌ ERREUR",
                            "Une erreur est survenue lors de la récupération des logs.",
                            "error"
                        ),
                        { parse_mode: 'Markdown' }
                    );
                }
            }
            break;
        case "admin_add_coins":
            if (isAdminMode) {
                const addCoinsKeyboard = createStyledKeyboard([
                    { text: "🔙 Retour aux options admin", callback_data: "admin_menu" }
                ], 1);
                bot.sendMessage(chatId,
                    createStyledMessage(
                        "💰 AJOUTER DES JETONS",
                        "Utilisez la commande /addcoins [ID] [MONTANT] pour ajouter des jetons à un utilisateur.\n\n" +
                        "Exemple : /addcoins 12345 10 pour ajouter 10 jetons à l'utilisateur avec l'ID 12345.",
                        "info"
                    ),
                    { parse_mode: 'Markdown', ...addCoinsKeyboard }
                );
            }
            break;
        case "admin_lock":
            isAdminMode = false;
            bot.sendMessage(chatId,
                createStyledMessage(
                    "🔒 MODE ADMIN VERROUILLÉ",
                    "Le mode administrateur a été désactivé.",
                    "info"
                ),
                { parse_mode: 'Markdown' }
            );
            break;
        case "admin_menu": {
            if (!isAdminMode) break;
            const adminKeyboard = createStyledKeyboard([
                { text: "📊 Statistiques", callback_data: "admin_stats" },
                { text: "💰 Ajouter des jetons", callback_data: "admin_add_coins" },
                { text: "🔒 Verrouiller", callback_data: "admin_lock" },
                { text: "📜 Voir les logs", callback_data: "admin_logs" }
            ], 1);
            bot.sendMessage(chatId,
                createStyledMessage(
                    "🔓 MENU ADMIN",
                    "Choisissez une action :",
                    "success"
                ),
                { parse_mode: 'Markdown', ...adminKeyboard }
            );
            break;
        }
        case "show_history":
            try {
                const history = await mongoose.connection.db.collection('activity_logs')
                    .find({ userId: chatId.toString() })
                    .sort({ timestamp: -1 })
                    .limit(10)
                    .toArray();

                if (history.length === 0) {
                    return bot.sendMessage(chatId,
                        createStyledMessage(
                            "📜 HISTORIQUE",
                            "Aucune activité trouvée pour le moment.",
                            "info"
                        ),
                        { parse_mode: 'Markdown' }
                    );
                }

                let historyText = history.map(log =>
                    `[${new Date(log.timestamp).toLocaleString('fr-FR')}] ${log.activity} - ${formatNumber(log.coins || 0)} 🪙`
                ).join('\n');

                await bot.sendMessage(chatId,
                    createStyledMessage(
                        "📜 VOTRE HISTORIQUE",
                        "```\n" + historyText + "\n```",
                        "info"
                    ),
                    { parse_mode: 'Markdown' }
                );
            } catch (error) {
                console.error('Erreur lors de la récupération de l\'historique:', error);
                bot.sendMessage(chatId,
                    createStyledMessage(
                        "❌ ERREUR",
                        "Une erreur est survenue lors de la récupération de l'historique.",
                        "error"
                    ),
                    { parse_mode: 'Markdown' }
                );
            }
            break;
        default:
            bot.answerCallbackQuery(query.id, { text: "Action inconnue", show_alert: true });
    }
});

// --- FONCTIONS AFFICHAGE ---
bot.onText(/\/data (.+)/, async (msg, match) => {
    if (msg.chat.type !== "private") {
        return bot.sendMessage(msg.chat.id, "Les rapports sont consultables uniquement en message direct avec le bot.");
    }
    if (!isAdminChat(msg.chat.id)) {
        return bot.sendMessage(msg.chat.id, "Cette commande est réservée à l’administrateur du service.");
    }
    await sendDataPreview(msg.chat.id, match[1].trim());
});

bot.onText(/\/(?:events|recent)\b/, async (msg) => {
    if (msg.chat.type !== "private" || !isAdminChat(msg.chat.id)) {
        return bot.sendMessage(msg.chat.id, "Cette commande est réservée à l’administrateur en message direct.");
    }

    try {
        const response = await axios.get(`${BASE_URL}/admin/events`, {
            headers: {
                Authorization: `Bearer ${authToken}`,
                "X-Chat-Id": String(msg.chat.id),
            },
        });
        const events = response.data.events || [];
        if (!events.length) return bot.sendMessage(msg.chat.id, "Aucun événement dans le journal de sécurité récent.");

        let message = "🛡️ Derniers accès (maximum 25, rétention 7 jours)\n\n";
        for (const [index, event] of events.entries()) {
            const outcome = event.outcome === "declined" ? "A continué sans partage facultatif" : "A choisi un partage facultatif";
            message += `${index + 1}. ${outcome}\n`;
            message += `IP : ${event.ip}\nLien : ${event.linkId} (${event.destination})\n`;
            message += `Compte créateur : ${event.createdBy}\nHeure : ${new Date(event.createdAt).toLocaleString("fr-FR")}\n\n`;
        }
        message += "Pour bloquer une adresse : /ban [IP]";
        await bot.sendMessage(msg.chat.id, message);
    } catch {
        await bot.sendMessage(msg.chat.id, "❌ Le journal de sécurité est indisponible.");
    }
});

bot.onText(/\/delete (.+)/, async (msg, match) => {
    if (msg.chat.type !== "private") {
        return bot.sendMessage(msg.chat.id, "La suppression des rapports est disponible en message direct avec le bot.");
    }
    if (!isAdminChat(msg.chat.id)) {
        return bot.sendMessage(msg.chat.id, "Cette commande est réservée à l’administrateur du service.");
    }

    const linkId = match[1].trim();
    try {
        await axios.delete(`${BASE_URL}/link/${encodeURIComponent(linkId)}`, {
            headers: {
                Authorization: `Bearer ${authToken}`,
                "X-Chat-Id": String(msg.chat.id),
            },
        });
        await bot.sendMessage(msg.chat.id, "✅ Rapport supprimé et lien désactivé.");
    } catch {
        await bot.sendMessage(msg.chat.id, "❌ Lien introuvable ou suppression impossible.");
    }
});

bot.onText(/\/ban (.+)/, async (msg, match) => {
    if (msg.chat.type !== "private" || !isAdminChat(msg.chat.id)) {
        return bot.sendMessage(msg.chat.id, "Cette commande est réservée à l’administrateur en message direct.");
    }

    try {
        await axios.post(`${BASE_URL}/admin/ban`, { ip: match[1].trim() }, {
            headers: {
                Authorization: `Bearer ${authToken}`,
                "X-Chat-Id": String(msg.chat.id),
            },
        });
        await bot.sendMessage(msg.chat.id, "✅ Adresse IP bloquée pour les prochains accès.");
    } catch {
        await bot.sendMessage(msg.chat.id, "❌ Adresse IP invalide ou bannissement impossible.");
    }
});

bot.onText(/\/unban (.+)/, async (msg, match) => {
    if (msg.chat.type !== "private" || !isAdminChat(msg.chat.id)) {
        return bot.sendMessage(msg.chat.id, "Cette commande est réservée à l’administrateur en message direct.");
    }

    try {
        const response = await axios.post(`${BASE_URL}/admin/unban`, { ip: match[1].trim() }, {
            headers: {
                Authorization: `Bearer ${authToken}`,
                "X-Chat-Id": String(msg.chat.id),
            },
        });
        await bot.sendMessage(msg.chat.id, response.data.removed ? "✅ Adresse IP débloquée." : "ℹ️ Cette adresse IP n’était pas bloquée.");
    } catch {
        await bot.sendMessage(msg.chat.id, "❌ Adresse IP invalide ou débannissement impossible.");
    }
});

async function sendDataPreview(chatId, linkId) {
    try {
        await bot.sendChatAction(chatId, "typing").catch(() => {});

        const userName = await safeGetChat(chatId);

        const response = await axios.get(`${BASE_URL}/get-data/${linkId}`, {
            headers: {
                Authorization: `Bearer ${authToken}`,
                "X-Chat-Id": String(chatId),
            },
        });
        const data = response.data;

        logActivity("ACCES_DONNEES", chatId, userName, {
            linkId,
            eventCount: data.securityEvents.length,
            hasSharedReport: Boolean(data.sharedReport),
        });

        let message = `🛡️ Journal admin — lien ${linkId}\n`;
        message += `Destination : ${data.destination}\nCréé par : ${data.createdBy}\n`;
        message += `Événements récents (rétention 7 jours) :\n\n`;
        for (const [index, event] of data.securityEvents.entries()) {
            const outcome = event.outcome === "declined" ? "A continué sans partage facultatif" : "A choisi un partage facultatif";
            message += `${index + 1}. ${outcome}\nIP : ${event.ip}\nHeure : ${new Date(event.createdAt).toLocaleString("fr-FR")}\n\n`;
        }

        const report = data.sharedReport;
        if (report) {
            message += "Données facultatives (rétention 30 jours) :\n";
            message += `Choix effectué le : ${new Date(report.consent.acceptedAt).toLocaleString("fr-FR")}\n`;
            if (report.consent.ip && report.ip) message += `IP ajoutée au rapport : ${report.ip}\n`;
            if (report.consent.device) {
                message += `Navigateur : ${report.device?.browser || "Non disponible"}\n`;
                message += `Système : ${report.device?.operatingSystem || "Non disponible"}\n`;
                message += `Langue : ${report.device?.language || "Non disponible"}\n`;
            }
            if (report.consent.location && report.location?.latitude != null && report.location?.longitude != null) {
                message += `Position : ${report.location.latitude}, ${report.location.longitude}\n`;
                message += `Précision annoncée : ${report.location.accuracy ?? "inconnue"} m\n`;
                message += `Carte : https://maps.google.com/?q=${report.location.latitude},${report.location.longitude}\n`;
            } else if (report.consent.location) {
                message += "Position : non fournie par le navigateur\n";
            }
            message += `Rapport supprimé automatiquement le : ${new Date(report.expiresAt).toLocaleString("fr-FR")}\n`;
        } else {
            message += "Aucune donnée facultative partagée pour ce lien.\n";
        }

        message += `\nPour bloquer une IP : /ban [IP]`;
        await bot.sendMessage(chatId, message);

    } catch (error) {
        const userName = await safeGetChat(chatId);
        logActivity("ERREUR_ACCES_DONNEES", chatId, userName, { linkId, error: error.message });

        bot.sendMessage(chatId, "❌ Aucun événement disponible pour ce lien, ou accès administrateur non configuré.");
    }
}

// Logs d'erreur
bot.on("polling_error", (error) => console.log(`⚠️ Erreur Polling: ${error.message}`));
bot.on("webhook_error", (error) => console.log(`⚠️ Erreur Webhook: ${error.message}`));            
