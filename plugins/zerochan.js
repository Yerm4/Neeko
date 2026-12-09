import {
    safelyResponse,
    marcarLeidoSeguro,
    actualizarPresenciaSegura
} from '#core/response.js';

const USER_AGENT = 'NeekoBot/1.0 (WhatsApp Bot)';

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

function capitalizarConsulta(texto) {
    return texto
        .split(/\s+/)
        .filter(Boolean)
        .map((p) => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase())
        .join(' ');
}

async function resolverEtiquetaZerochan(consulta) {
    const limpia = consulta.trim();
    if (!limpia) return '';

    try {
        const suggestUrl = `https://www.zerochan.net/suggest?q=${encodeURIComponent(limpia)}&limit=8`;
        const res = await fetch(suggestUrl, {
            headers: {
                'User-Agent': USER_AGENT,
                Referer: 'https://www.zerochan.net/'
            }
        });

        if (res.ok) {
            const raw = await res.text();
            const lineas = raw
                .split(/\r?\n/)
                .map((l) => l.trim())
                .filter(Boolean);

            const sugerencias = lineas.map((linea) => {
                const [nombre = '', tipo = ''] = linea.split('|');
                return { nombre: nombre.trim(), tipo: tipo.trim().toLowerCase() };
            }).filter((s) => s.nombre);

            if (sugerencias.length > 0) {
                const exacta = sugerencias.find(
                    (s) => s.nombre.toLowerCase() === limpia.toLowerCase()
                );
                if (exacta) return exacta.nombre;

                const personajeOSerie = sugerencias.find(
                    (s) => s.tipo === 'character' || s.tipo === 'series' || s.tipo === 'game'
                );
                if (personajeOSerie) return personajeOSerie.nombre;

                return sugerencias[0].nombre;
            }
        }
    } catch {
        // Fallback a capitalización directa
    }

    return capitalizarConsulta(limpia);
}

async function consultarZerochanJson(etiqueta) {
    const slug = encodeURIComponent(etiqueta.replace(/\s+/g, '+')).replace(/%2B/g, '+');
    const url = `https://www.zerochan.net/${slug}?json&s=fav&l=25`;

    const res = await fetch(url, {
        headers: {
            'User-Agent': USER_AGENT,
            Accept: 'application/json',
            Referer: 'https://www.zerochan.net/'
        }
    });

    if (res.status === 429) {
        throw new Error('ZEROCHAN_RATE_LIMIT');
    }
    if (!res.ok) {
        return [];
    }

    const data = await res.json();
    if (Array.isArray(data?.items)) return data.items;
    if (data?.id) return [data];
    return [];
}

function construirUrlsDescargaZerochan(item) {
    const urls = [];
    const thumb = item?.thumbnail || '';

    if (thumb) {
        // Intentar versión 600px y full en static.zerochan.net antes que la miniatura de 240px
        const preview600 = thumb.replace(/\.240\./, '.600.');
        const fullMatch = thumb.match(/^https?:\/\/s\d+\.zerochan\.net\/(.+?)\.(?:240|600)\.(\d+)\.(jpg|png|webp)$/i);
        if (fullMatch) {
            const [, nombreArchivo, id, ext] = fullMatch;
            urls.push(`https://static.zerochan.net/${nombreArchivo}.full.${id}.${ext}`);
        }
        if (preview600 !== thumb) {
            urls.push(preview600);
        }
        urls.push(thumb);
    }

    return [...new Set(urls)];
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

        if (!baseText) {
            await safelyResponse(
                sock,
                msg,
                'Escribe el personaje o anime que quieres buscar en Zerochan.\nEjemplo: *!zc sukuna* o *!zc frieren*',
                true
            );
            return;
        }

        if (baseText.toLowerCase() === 'nsfw') {
            await safelyResponse(
                sock,
                msg,
                'Zerochan solo aloja arte e ilustraciones SFW (no tiene contenido explícito). Para búsquedas NSFW usa *!gb* o *!wh*.',
                true
            );
            return;
        }

        try {
            await marcarLeidoSeguro(sock, msg);
            await actualizarPresenciaSegura(sock, chatId, 'composing');

            const etiquetaResuelta = await resolverEtiquetaZerochan(baseText);
            let items = await consultarZerochanJson(etiquetaResuelta);

            if (items.length === 0) {
                const fallbackTag = capitalizarConsulta(baseText);
                if (fallbackTag !== etiquetaResuelta) {
                    items = await consultarZerochanJson(fallbackTag);
                }
            }

            if (items.length === 0) {
                await actualizarPresenciaSegura(sock, chatId, 'paused');
                await safelyResponse(
                    sock,
                    msg,
                    `No encontré ilustraciones en Zerochan para: *${baseText}*`,
                    true
                );
                return;
            }

            const elegido = items[Math.floor(Math.random() * items.length)];
            const candidatosUrl = construirUrlsDescargaZerochan(elegido);

            let bufferValido = null;
            let mimetypeValido = null;

            for (const url of candidatosUrl) {
                try {
                    const resImg = await fetch(url, {
                        headers: {
                            'User-Agent': USER_AGENT,
                            Referer: 'https://www.zerochan.net/'
                        }
                    });
                    if (!resImg.ok) continue;

                    const buf = Buffer.from(await resImg.arrayBuffer());
                    const mime = detectarMimetypeYValidez(buf);
                    if (mime) {
                        bufferValido = buf;
                        mimetypeValido = mime;
                        break;
                    }
                } catch {
                    // Probar siguiente URL de respaldo
                }
            }

            if (!bufferValido || !mimetypeValido) {
                throw new Error('No se pudo descargar una imagen válida de Zerochan');
            }

            await actualizarPresenciaSegura(sock, chatId, 'paused');
            await sock.sendMessage(
                chatId,
                {
                    image: bufferValido,
                    mimetype: mimetypeValido,
                    caption: `🎨 *Zerochan* | 🆔 ${elegido.id}\n🏷️ ${elegido.tag || etiquetaResuelta}`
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