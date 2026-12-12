import {
    safelyResponse,
    marcarLeidoSeguro,
    actualizarPresenciaSegura
} from '#core/response.js';
import { normalizarImagenParaWhatsApp } from '#core/downloadErrors.js';

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const ALIAS_ZEROCHAN = {
    miku: 'Hatsune Miku',
    sukuna: 'Ryomen Sukuna',
    gojo: 'Gojou Satoru',
    jjk: 'Jujutsu Kaisen',
    genshin: 'Genshin Impact',
    hsr: 'Honkai: Star Rail',
    csm: 'Chainsaw Man',
    frieren: 'Sousou no Frieren',
    ba: 'Blue Archive',
    nikke: 'GODDESS OF VICTORY: NIKKE',
    uma: 'Uma Musume Pretty Derby',
    zzz: 'Zenless Zone Zero',
    wuwa: 'Wuthering Waves'
};

function getZerochanHeaders() {
    const username = (process.env.ZEROCHAN_USERNAME || 'NeekoUser').trim();
    return {
        'User-Agent': `NeekoBot - ${username}`,
        Accept: 'application/json, text/plain, */*',
        Referer: 'https://www.zerochan.net/'
    };
}

function detectarMimetypeYValidez(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 100) return null;

    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
        return 'image/jpeg';
    }
    if (
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47
    ) {
        return 'image/png';
    }
    if (
        buffer.toString('ascii', 0, 4) === 'RIFF' &&
        buffer.toString('ascii', 8, 12) === 'WEBP'
    ) {
        return 'image/webp';
    }
    return null;
}

function normalizarConsultaZerochan(texto) {
    const limpio = texto.trim();
    const lower = limpio.toLowerCase();

    if (ALIAS_ZEROCHAN[lower]) {
        return ALIAS_ZEROCHAN[lower];
    }

    return limpio
        .split(/\s+/)
        .filter(Boolean)
        .map((p) => {
            const alias = ALIAS_ZEROCHAN[p.toLowerCase()];
            if (alias) return alias;
            return p.charAt(0).toUpperCase() + p.slice(1).toLowerCase();
        })
        .join(' ');
}

function construirUrlTagZerochan(etiqueta, paramsExtra = 'json&s=fav&l=25') {
    const slug = encodeURIComponent(etiqueta.trim().replace(/\s+/g, '+'))
        .replace(/%2B/g, '+')
        .replace(/%2C/g, ',');
    return `https://www.zerochan.net/${slug}?${paramsExtra}`;
}

async function fetchZerochanJsonSeguro(initialUrl) {
    let currentUrl = initialUrl;

    for (let hop = 0; hop < 4; hop++) {
        const res = await fetch(currentUrl, {
            signal: AbortSignal.timeout(12_000),
            headers: getZerochanHeaders(),
            redirect: 'manual'
        });

        if (res.status >= 300 && res.status < 400) {
            const location = res.headers.get('location');
            if (!location) break;

            const nextUrl = new URL(location, currentUrl);
            if (!nextUrl.searchParams.has('json')) {
                nextUrl.searchParams.set('json', '');
                nextUrl.searchParams.set('s', 'fav');
                nextUrl.searchParams.set('l', '25');
            }
            currentUrl = nextUrl.toString();
            continue;
        }

        if (res.status === 429) {
            throw new Error('ZEROCHAN_RATE_LIMIT');
        }

        if (!res.ok) {
            console.warn('[Zerochan Debug] HTTP no OK:', res.status, currentUrl);
            return null;
        }

        const rawText = await res.text();
        try {
            return JSON.parse(rawText);
        } catch {
            console.warn('[Zerochan Debug] Respuesta no JSON desde:', currentUrl);
            return null;
        }
    }

    return null;
}

async function buscarItemsZerochan(consultaOriginal) {
    const limpia = consultaOriginal.trim();

    if (!limpia) {
        const paginaAleatoria = Math.floor(Math.random() * 20) + 1;
        let data = await fetchZerochanJsonSeguro(
            `https://www.zerochan.net/?json&s=fav&l=25&p=${paginaAleatoria}`
        );

        if (!Array.isArray(data?.items) || data.items.length === 0) {
            data = await fetchZerochanJsonSeguro('https://www.zerochan.net/?json&s=fav&l=25&p=1');
        }

        return {
            items: Array.isArray(data?.items) ? data.items : [],
            tagUsado: 'Aleatorio'
        };
    }

    const normalizada = normalizarConsultaZerochan(limpia);
    const candidatosQuery = [normalizada];

    const partes = limpia.split(/\s+/).filter(Boolean);
    if (partes.length >= 2) {
        const tagsComa = partes
            .map((p) => ALIAS_ZEROCHAN[p.toLowerCase()] || (p.charAt(0).toUpperCase() + p.slice(1).toLowerCase()))
            .join(',');
        candidatosQuery.push(tagsComa);
    }

    for (const candidato of [...new Set(candidatosQuery)]) {
        const url = construirUrlTagZerochan(candidato);
        const data = await fetchZerochanJsonSeguro(url);

        if (Array.isArray(data?.items) && data.items.length > 0) {
            return { items: data.items, tagUsado: candidato };
        }
        if (data?.id) {
            return { items: [data], tagUsado: candidato };
        }
    }

    return { items: [], tagUsado: normalizada };
}

async function obtenerDetalleEntradaZerochan(id) {
    if (!id) return null;
    return await fetchZerochanJsonSeguro(`https://www.zerochan.net/${id}?json`);
}

export const zerochanCmd = {
    name: 'zerochan',
    triggers: ['!zc', '!zerochan'],
    cooldown: 5 * 1000,
    onlyAuthorized: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg, chatId, rawText } = ctx;
        const baseText = rawText.replace(/^!(?:zerochan|zc)\s*/i, '').trim();

        if (baseText.toLowerCase() === 'nsfw') {
            await safelyResponse(
                sock,
                msg,
                'Zerochan solo aloja arte e ilustraciones SFW. Para búsquedas NSFW usa *!gb* o *!wh*.',
                true
            );
            return;
        }

        try {
            await marcarLeidoSeguro(sock, msg);
            await actualizarPresenciaSegura(sock, chatId, 'composing');

            const { items, tagUsado } = await buscarItemsZerochan(baseText);

            if (items.length === 0) {
                await actualizarPresenciaSegura(sock, chatId, 'paused');
                await safelyResponse(
                    sock,
                    msg,
                    `No encontré ilustraciones en Zerochan para: *${baseText || 'aleatorio'}*`,
                    true
                );
                return;
            }

            const elegido = items[Math.floor(Math.random() * items.length)];
            const detalle = await obtenerDetalleEntradaZerochan(elegido.id);

            const candidatosUrl = [
                detalle?.full,
                detalle?.medium,
                elegido?.thumbnail?.replace(/\.240\./, '.600.'),
                elegido?.thumbnail
            ].filter(Boolean);

            let imagenFinal = null;

            for (const url of [...new Set(candidatosUrl)]) {
                try {
                    const resImg = await fetch(url, {
                        signal: AbortSignal.timeout(15_000),
                        headers: {
                            ...getZerochanHeaders(),
                            Accept: 'image/jpeg,image/png,image/*;q=0.8'
                        }
                    });
                    if (!resImg.ok) continue;

                    const contentLength = Number(resImg.headers.get('content-length'));
                    if (Number.isFinite(contentLength) && contentLength > MAX_IMAGE_BYTES) {
                        continue;
                    }

                    const buf = Buffer.from(await resImg.arrayBuffer());
                    if (buf.length > MAX_IMAGE_BYTES) continue;

                    const mime = detectarMimetypeYValidez(buf);
                    if (!mime) continue;

                    const normalizada = await normalizarImagenParaWhatsApp(buf, mime);
                    if (normalizada) {
                        imagenFinal = normalizada;
                        break;
                    }
                } catch {
                    // Probar siguiente resolución disponible
                }
            }

            if (!imagenFinal) {
                throw new Error(`No se pudo descargar ninguna variante válida para ID ${elegido.id}`);
            }

            const etiquetaMostrar = detalle?.primary || elegido.tag || tagUsado;

            await actualizarPresenciaSegura(sock, chatId, 'paused');
            await sock.sendMessage(
                chatId,
                {
                    image: imagenFinal.buffer,
                    mimetype: imagenFinal.mimetype,
                    caption: `🎨 *Zerochan* | 🆔 ${elegido.id}\n🏷️ ${etiquetaMostrar}`
                },
                { quoted: msg }
            );
        } catch (error) {
            console.error('Error en comando zerochan:', error);
            await actualizarPresenciaSegura(sock, chatId, 'paused');

            const motivo =
                error?.message === 'ZEROCHAN_RATE_LIMIT'
                    ? 'Zerochan limitó temporalmente las peticiones. Intenta en unos segundos.'
                    : 'No pude obtener la imagen de Zerochan :(';

            await safelyResponse(sock, msg, motivo, true);
        }
    }
};