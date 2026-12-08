import { SETTINGS } from '#config/settings.js';
import {
    safelyResponse,
    marcarLeidoSeguro,
    actualizarPresenciaSegura
} from '#core/response.js';

const EXTENSIONES_IMAGEN = ['.jpg', '.jpeg', '.png', '.webp'];

function esImagenSoportada(url = '') {
    const limpia = url.split('?')[0].toLowerCase();
    return EXTENSIONES_IMAGEN.some((ext) => limpia.endsWith(ext));
}

function detectarMimetypeYValidez(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 100) {
        return null;
    }

    // JPEG: FF D8 FF
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
        return 'image/jpeg';
    }

    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47
    ) {
        return 'image/png';
    }

    // WEBP: "RIFF" en 0..3 y "WEBP" en 8..11
    if (
        buffer.toString('ascii', 0, 4) === 'RIFF' &&
        buffer.toString('ascii', 8, 12) === 'WEBP'
    ) {
        return 'image/webp';
    }

    return null;
}

export const gelbooruCmd = {
    name: 'gelbooru',
    triggers: ['!gb', '!gelbooru'],
    cooldown: 8 * 1000,
    onlyAuthorized: false,
    onlyGroup: false,
    async execute(ctx) {
        const { sock, msg, chatId, rawText } = ctx;
        const { apiKey, userId } = SETTINGS.gelbooru || {};
        if (!apiKey || !userId) {
            await safelyResponse(sock, msg, 'Archivo .env falta.', true);
            return;
        }
        const isGroup = Boolean(chatId.endsWith('@g.us'));

        const baseText = rawText.replace(/^!(?:gelbooru|gb)\s*/i, '').trim();

        const tags = isGroup
            ? `${baseText.replace(/rating:\S+/gi, '').trim()} rating:general sort:random`.trim()
            : `${baseText} sort:random`.trim();

        const endpoint = new URL('/index.php', 'https://gelbooru.com');
        endpoint.search = new URLSearchParams({
            page: 'dapi',
            s: 'post',
            q: 'index',
            json: '1',
            limit: '25',
            tags,
            api_key: apiKey,
            user_id: userId
        }).toString();

        try {
            await marcarLeidoSeguro(sock, msg);
            await actualizarPresenciaSegura(sock, chatId, 'composing');

            const resApi = await fetch(endpoint, {
                headers: {
                    'User-Agent': 'Mozilla/5.0',
                    Referer: 'https://gelbooru.com/'
                }
            });

            if (!resApi.ok) {
                throw new Error(`HTTP ${resApi.status} al consultar Gelbooru`);
            }

            const data = await resApi.json();
            const posts = Array.isArray(data?.post) ? data.post : [];
            const soloImagenes = posts.filter((p) => esImagenSoportada(p?.file_url));

            if (soloImagenes.length === 0) {
                await actualizarPresenciaSegura(sock, chatId, 'paused');
                await safelyResponse(
                    sock,
                    msg,
                    `No encontré imágenes compatibles para: *${tags}*`,
                    true
                );
                return;
            }

            const elegido = soloImagenes[Math.floor(Math.random() * soloImagenes.length)];

            const resImg = await fetch(elegido.file_url, {
                headers: {
                    'User-Agent': 'Mozilla/5.0',
                    Referer: 'https://gelbooru.com/'
                }
            });

            const contentType = resImg.headers.get('content-type') || '';
            const bufferImg = Buffer.from(await resImg.arrayBuffer());
            const mimetypeDetectado = detectarMimetypeYValidez(bufferImg);

            console.log('[Gelbooru img debug]', {
                id: elegido.id,
                url: elegido.file_url,
                status: resImg.status,
                contentType,
                bytes: bufferImg.length,
                mimetypeDetectado,
                primerosBytesHex: bufferImg.subarray(0, 12).toString('hex')
            });

            if (!resImg.ok || !mimetypeDetectado) {
                throw new Error(
                    `Archivo inválido o corrupto (status=${resImg.status}, contentType=${contentType}, bytes=${bufferImg.length})`
                );
            }

            await actualizarPresenciaSegura(sock, chatId, 'paused');
            await sock.sendMessage(
                chatId,
                {
                    image: bufferImg,
                    mimetype: mimetypeDetectado,
                    caption: `🆔 ${elegido.id} | ⭐ ${elegido.score ?? 0}\n🏷️ ${tags}`
                },
                { quoted: msg }
            );
        } catch (error) {
            console.error('Error en comando gelbooru:', error);
            await actualizarPresenciaSegura(sock, chatId, 'paused');
            await safelyResponse(
                sock,
                msg,
                'No pude enviar la imagen:(',
                true
            );
        }
    }
};