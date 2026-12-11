try {
    process.loadEnvFile?.();
} catch {
    // Ignorar si no existe .env o ya fue cargado con --env-file
}

export const SETTINGS = {
    botName: 'Neeko',
    groupSuffix: '@g.us',
    carpetaSesion: 'sesion_whatsapp',
    adminJids: [
        '584121569143@s.whatsapp.net',
        '120363434038522931@g.us'
    ],
    gruposPermitidos: [
        '120363343384113982@g.us',
        '120363411276717243@g.us',
        '120363434038522931@g.us',
        '120363412660991921@g.us',
        '120363402028450233@g.us',
        '120363423995100271@g.us',
        '120363330423060336@g.us',
        '120363322929313763@g.us',
        "120363431286337159@g.us"
    ],
    permitirChatsPrivados: true,
    cookies: {
        fb: 'config/cookies/fb_cookies.txt',
        ig: 'config/cookies/ig_cookies.txt',
        x: 'config/cookies/x_cookies.txt',
        yt: 'config/cookies/yt_cookies.txt'
    },
    links: {
        canal: 'https://whatsapp.com/channel/0029VbECk1EFSAt7sWsPrc1f',
        canalPostId: 100,
        github: 'https://github.com/Yerm4/Neeko',
        kofi: 'https://ko-fi.com/yerm4'
    },
    gelbooru: {
        apiKey: process.env.GELBOORU_API_KEY?.trim() || '',
        userId: process.env.GELBOORU_USER_ID?.trim() || ''
    },
    gemini: {
        apiKey: process.env.GEMINI_API_KEY?.trim() || ''
    },
    cotizave: {
        apiKey: process.env.COTIZAVE_API_KEY?.trim() || null
    },
    wallhaven: {
        apiKey: process.env.WALLHAVEN_API_KEY?.trim() || null
    }
};