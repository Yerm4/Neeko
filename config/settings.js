export const SETTINGS = {
    botName: 'Neeko',
    groupSuffix: '@g.us',
    carpetaSesion: 'sesion_whatsapp',
    adminJids: ['584121569143@s.whatsapp.net',
    '120363434038522931@g.us'],
    gruposPermitidos: ['120363343384113982@g.us',
    "120363411276717243@g.us",
    "120363434038522931@g.us",
    "120363412660991921@g.us"],
    permitirChatsPrivados: true,
    gelbooru: {
        apiKey: process.env.GELBOORU_API_KEY || "",
        userId: process.env.GELBOORU_USER_ID || ''
    },
    gemini: {
        apiKey: process.env.GEMINI_API_KEY || ""
    },
    cotizave: {
        apiKey: process.env.COTIZAVE_API_KEY || null
    }
};
