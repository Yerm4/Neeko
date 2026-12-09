import { SETTINGS } from '#config/settings.js';
import {
    safelyResponse,
    marcarLeidoSeguro,
    actualizarPresenciaSegura
} from '#core/response.js';
import { isAuthorized, responderNoAutorizado } from '#core/permisos.js';
import { isGroupNsfwEnabled, setGroupNsfwEnabled } from '#core/database.js';

const MAX_DIRECT_IMAGE_BYTES = 8 * 1024 * 1024;

function generarSeed() {
    const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let seed = '';
    for (let i = 0; i < 6; i++) {
        seed += chars[Math.floor(Math.random() * chars.length)];
    }
    return seed;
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

/**
 * Función terciaria para Wallhaven en modo SFW:
 * Alterna entre purity=100 (solo SFW, 70%) y purity=110 (SFW + Sketchy, 30%).
 */
function obtenerPuritiesSfw() {
    return Math.random() < 0.7 ? ['100', '110'] : ['110', '100'];
}

async function consultarWallhaven({ query, categories, purity, apiKey }) {
    const endpoint = new URL('https://wallhaven.cc/api/v1/search');
    endpoint.search = new URLSearchParams({
        q: query,
        categories,
        purity,
        sorting: 'random',
        seed: generarSeed()
    }).toString();

    const headers = {
        'User-Agent': 'NeekoBot/1.0'
    };
    if (apiKey) {
        headers['X-API-Key'] = apiKey;
    }

    const res = await fetch(endpoint, { headers });
    if (res.status === 401) {
        throw new Error('WALLHAVEN_INVALID_KEY');
    }
    if (res.status === 429) {
        throw new Error('WALLHAVEN_RATE_LIMIT');
    }
    if (!res.ok) {
        throw new Error(`HTTP ${res.status} al consultar Wallhaven`);
    }

    const json = await res.json();
    return Array.isArray(json?.data) ? json.data : [];
}

export const wallhavenCmd = {
    name: 'wallhaven',
    triggers: ['!wh', '!wallhaven'],
    cooldown: 5 * 1000,
    onlyAuthorized: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg, chatId, rawText, senderId, senderAlt, senderIdentities } = ctx;
        const apiKey = (SETTINGS.wallhaven?.apiKey || process.env.WALLHAVEN_API_KEY || '').trim();

        const isGroup = Boolean(chatId.endsWith('@g.us'));
        const baseText = rawText.replace(/^!(?:wallhaven|wh)\s*/i, '').trim();
        const subCmd = baseText.toLowerCase();

        if (subCmd === 'nsfw' || subCmd === 'sfw' || subCmd === 'estado' || subCmd === 'status') {
            if (!isGroup) {
                await safelyResponse(
                    sock,
                    msg,
                    'En chats privados el modo *NSFW* siempre está permitido.',
                    true
                );
                return;
            }

            const autorizado = await isAuthorized(
                sock,
                chatId,
                senderId,
                senderAlt,
                senderIdentities,
                msg
            );

            if (!autorizado) {
                await responderNoAutorizado(sock, msg);
                return;
            }

            if (subCmd === 'estado' || subCmd === 'status') {
                const activo = isGroupNsfwEnabled(chatId);
                await safelyResponse(
                    sock,
                    msg,
                    `*Filtro de imágenes en este grupo:* ${activo ? 'NSFW permitido' : 'Modo SFW (general + sketchy)'}\nUsa *!wh nsfw* o *!wh sfw* para cambiarlo.`,
                    true
                );
                return;
            }

            const activarNsfw = subCmd === 'nsfw';
            setGroupNsfwEnabled(chatId, activarNsfw);

            await safelyResponse(
                sock,
                msg,
                activarNsfw
                    ? '*Modo NSFW activado* en este grupo (para *!wh* y *!gb*).'
                    : '*Modo SFW activado* en este grupo (para *!wh* y *!gb*).',
                true
            );
            return;
        }

        if (!baseText) {
            await safelyResponse(
                sock,
                msg,
                'Escribe lo que quieres buscar en Wallhaven.\nEjemplo: *!wh sukuna jjk*\nAdmins: *!wh nsfw* | *!wh sfw*',
                true
            );
            return;
        }

        const nsfwPermitido = isGroupNsfwEnabled(chatId);

        // Detectar modificadores opcionales cuando el grupo tiene NSFW habilitado
        let queryLimpia = baseText;
        let purityManual = null;

        if (nsfwPermitido) {
            if (/\b(?:nsfw|explicit)\b/i.test(queryLimpia)) {
                purityManual = apiKey ? '001' : '110';
                queryLimpia = queryLimpia.replace(/\b(?:nsfw|explicit)\b/gi, '').trim();
            } else if (/\bsketchy\b/i.test(queryLimpia)) {
                purityManual = '010';
                queryLimpia = queryLimpia.replace(/\bsketchy\b/gi, '').trim();
            } else if (/\bsfw\b/i.test(queryLimpia)) {
                purityManual = '100';
                queryLimpia = queryLimpia.replace(/\bsfw\b/gi, '').trim();
            }
        } else {
            queryLimpia = queryLimpia
                .replace(/\b(?:nsfw|explicit|rating:\S+)\b/gi, '')
                .trim();
        }

        if (!queryLimpia) {
            await safelyResponse(
                sock,
                msg,
                'Indica un término de búsqueda junto al filtro. Ejemplo: *!wh sukuna*',
                true
            );
            return;
        }

        try {
            await marcarLeidoSeguro(sock, msg);
            await actualizarPresenciaSegura(sock, chatId, 'composing');

            let resultados = [];
            let purityUsado = '100';

            if (nsfwPermitido) {
                purityUsado = purityManual || (apiKey ? '111' : '110');
                resultados = await consultarWallhaven({
                    query: queryLimpia,
                    categories: '010',
                    purity: purityUsado,
                    apiKey
                });

                // Si no hubo en categoría Anime (010), ampliar a General + Anime (110)
                if (resultados.length === 0) {
                    resultados = await consultarWallhaven({
                        query: queryLimpia,
                        categories: '110',
                        purity: purityUsado,
                        apiKey
                    });
                }
            } else {
                const puritiesSfw = obtenerPuritiesSfw();
                for (const p of puritiesSfw) {
                    purityUsado = p;
                    resultados = await consultarWallhaven({
                        query: queryLimpia,
                        categories: '010',
                        purity: p,
                        apiKey
                    });
                    if (resultados.length > 0) break;
                }

                if (resultados.length === 0) {
                    purityUsado = '100';
                    resultados = await consultarWallhaven({
                        query: queryLimpia,
                        categories: '110',
                        purity: '100',
                        apiKey
                    });
                }
            }

            if (resultados.length === 0) {
                await actualizarPresenciaSegura(sock, chatId, 'paused');
                await safelyResponse(
                    sock,
                    msg,
                    `No encontré imágenes en Wallhaven para: *${queryLimpia}*`,
                    true
                );
                return;
            }

            const elegido = resultados[Math.floor(Math.random() * resultados.length)];

            // Evitar descargas gigantes (>8 MB) usando la vista previa de alta resolución
            const usarOriginal =
                Boolean(elegido.path) &&
                (!elegido.file_size || Number(elegido.file_size) <= MAX_DIRECT_IMAGE_BYTES);

            const urlDescarga = usarOriginal
                ? elegido.path
                : elegido.thumbs?.original || elegido.thumbs?.large || elegido.path;

            const resImg = await fetch(urlDescarga, {
                headers: { 'User-Agent': 'NeekoBot/1.0' }
            });
            const bufferImg = Buffer.from(await resImg.arrayBuffer());
            const mimetypeDetectado = detectarMimetypeYValidez(bufferImg);

            if (!resImg.ok || !mimetypeDetectado) {
                throw new Error(`No se pudo descargar una imagen válida desde Wallhaven (${resImg.status})`);
            }

            const etiquetaPureza =
                elegido.purity === 'nsfw'
                    ? 'NSFW'
                    : elegido.purity === 'sketchy'
                        ? 'Sketchy'
                        : 'SFW';

            await actualizarPresenciaSegura(sock, chatId, 'paused');
            await sock.sendMessage(
                chatId,
                {
                    image: bufferImg,
                    mimetype: mimetypeDetectado,
                    caption: `🆔 ${elegido.id} | ${etiquetaPureza}\n ${elegido.resolution || 'HD'} | 🔍 ${queryLimpia}`
                },
                { quoted: msg }
            );
        } catch (error) {
            console.error('Error en comando wallhaven:', error);
            await actualizarPresenciaSegura(sock, chatId, 'paused');

            let motivo = 'No pude obtener la imagen de Wallhaven :(';
            if (error?.message === 'WALLHAVEN_INVALID_KEY') {
                motivo = 'La *WALLHAVEN_API_KEY* configurada en `.env` no es válida.';
            } else if (error?.message === 'WALLHAVEN_RATE_LIMIT') {
                motivo = 'Wallhaven limitó temporalmente las peticiones. Intenta en unos segundos.';
            }

            await safelyResponse(sock, msg, motivo, true);
        }
    }
};