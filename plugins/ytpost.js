import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
    safelyResponse,
    marcarLeidoSeguro,
    actualizarPresenciaSegura
} from '#core/response.js';
import { asegurarVideoCompatibleWhatsApp } from '#core/videoNormalize.js';
import { ejecutarEnColaDescarga } from '#core/downloadQueue.js';
import {
    construirHeaderCookie,
    descargarImagenBuffer,
    enviarAlbumImagenes,
    manejarErrorDescarga
} from '#core/downloadErrors.js';

const MAX_IMAGES = 5;
const MAX_GIF_BYTES = 20 * 1024 * 1024; // 20 MB
const TEMP_DIR = path.join(os.tmpdir(), 'neeko-ytdlp');

function extraerUrl(texto) {
    const match = texto.match(/https?:\/\/[^\s]+/i);
    return match ? match[0].replace(/[)>.,]+$/, '') : null;
}

function esUrlPostComunidadYoutube(urlStr) {
    try {
        const parsed = new URL(urlStr);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;

        const host = parsed.hostname.replace(/^www\.|^m\./i, '').toLowerCase();
        if (host !== 'youtube.com' && !host.endsWith('.youtube.com')) return false;

        if (/^\/post\/[^/?#]+/i.test(parsed.pathname)) return true;
        if (/\/community\/?$/i.test(parsed.pathname) && parsed.searchParams.has('lb')) return true;

        return false;
    } catch {
        return false;
    }
}

function extraerJsonBalanceado(html, marcador) {
    const idx = html.indexOf(marcador);
    if (idx === -1) return null;

    const inicio = html.indexOf('{', idx + marcador.length);
    if (inicio === -1) return null;

    let profundidad = 0;
    let enString = false;
    let escapado = false;

    for (let i = inicio; i < html.length; i++) {
        const ch = html[i];

        if (enString) {
            if (escapado) {
                escapado = false;
            } else if (ch === '\\') {
                escapado = true;
            } else if (ch === '"') {
                enString = false;
            }
            continue;
        }

        if (ch === '"') {
            enString = true;
        } else if (ch === '{') {
            profundidad++;
        } else if (ch === '}') {
            profundidad--;
            if (profundidad === 0) {
                try {
                    return JSON.parse(html.slice(inicio, i + 1));
                } catch {
                    return null;
                }
            }
        }
    }

    return null;
}

function buscarBackstagePost(nodo) {
    if (!nodo || typeof nodo !== 'object') return null;

    if (nodo.backstagePostRenderer) {
        return nodo.backstagePostRenderer;
    }

    if (Array.isArray(nodo)) {
        for (const item of nodo) {
            const hallado = buscarBackstagePost(item);
            if (hallado) return hallado;
        }
        return null;
    }

    for (const val of Object.values(nodo)) {
        if (val && typeof val === 'object') {
            const hallado = buscarBackstagePost(val);
            if (hallado) return hallado;
        }
    }

    return null;
}

function optimizarUrlImagenGoogle(rawUrl) {
    if (!rawUrl) return null;
    const conProtocolo = rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl;
    if (conProtocolo.includes('googleusercontent.com') || conProtocolo.includes('ggpht.com')) {
        return conProtocolo.replace(/=s\d+[^?#]*/i, '=s0');
    }
    return conProtocolo;
}

function extraerTextoRuns(runsObj) {
    if (!runsObj) return '';
    if (typeof runsObj.simpleText === 'string') return runsObj.simpleText.trim();
    if (Array.isArray(runsObj.runs)) {
        return runsObj.runs
            .map((r) => r?.text || '')
            .join('')
            .trim();
    }
    return '';
}

function extraerMediaDeBackstagePost(post) {
    const caption = extraerTextoRuns(post?.contentText);
    const autor = extraerTextoRuns(post?.authorText);
    const attachment = post?.backstageAttachment || {};
    const urls = [];

    const itemsCarrusel = attachment.postMultiImageRenderer?.images || [];
    for (const item of itemsCarrusel) {
        const thumbs = item?.backstageImageRenderer?.image?.thumbnails || [];
        const mejor = thumbs[thumbs.length - 1]?.url;
        if (mejor) {
            urls.push(optimizarUrlImagenGoogle(mejor));
        }
    }

    if (urls.length === 0 && attachment.backstageImageRenderer?.image?.thumbnails) {
        const thumbs = attachment.backstageImageRenderer.image.thumbnails;
        const mejor = thumbs[thumbs.length - 1]?.url;
        if (mejor) {
            urls.push(optimizarUrlImagenGoogle(mejor));
        }
    }

    if (urls.length === 0 && Array.isArray(attachment.pollRenderer?.choices)) {
        for (const choice of attachment.pollRenderer.choices) {
            const thumbs = choice?.image?.thumbnails || [];
            const mejor = thumbs[thumbs.length - 1]?.url;
            if (mejor) {
                urls.push(optimizarUrlImagenGoogle(mejor));
            }
        }
    }

    return {
        urls: [...new Set(urls.filter(Boolean))],
        caption,
        autor
    };
}

async function obtenerPostComunidadYoutube(urlPost) {
    const cookieExtra = await construirHeaderCookie('yt', ['youtube.com']);
    const cookieHeader = ['CONSENT=YES+cb.20260101-00-p0.es+FX+999', cookieExtra]
        .filter(Boolean)
        .join('; ');

    const urlConConsent = new URL(urlPost);
    if (!urlConConsent.searchParams.has('ucbcb')) {
        urlConConsent.searchParams.set('ucbcb', '1');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);

    try {
        const res = await fetch(urlConConsent.toString(), {
            signal: controller.signal,
            redirect: 'follow',
            headers: {
                'User-Agent':
                    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
                Cookie: cookieHeader
            }
        });

        if (!res.ok) {
            const err = new Error(`HTTP ${res.status}`);
            if (res.status === 404) err.neekoTipo = 'no_disponible';
            if (res.status === 429) err.neekoTipo = 'rate_limit';
            throw err;
        }

        const html = await res.text();
        const ytData =
            extraerJsonBalanceado(html, 'var ytInitialData =') ||
            extraerJsonBalanceado(html, 'window["ytInitialData"] =');

        if (!ytData) {
            return null;
        }

        const post = buscarBackstagePost(ytData);
        if (!post) {
            return null;
        }

        return extraerMediaDeBackstagePost(post);
    } finally {
        clearTimeout(timer);
    }
}

export const ytpostCmd = {
    name: 'ytpost',
    triggers: ['!ytpost', '!ytcomunidad', '!ytcommunity'],
    cooldown: 10 * 1000,
    onlyAuthorized: false,
    onlyGroup: false,
    onlyPrivate: false,

    async execute(ctx) {
        const { sock, msg, chatId, rawText } = ctx;
        const url = extraerUrl(rawText);

        if (!url || !esUrlPostComunidadYoutube(url)) {
            await safelyResponse(
                sock,
                msg,
                'Envía un enlace válido de una publicación de comunidad de YouTube. Ejemplo: *!ytpost https://www.youtube.com/post/Ugkx...*',
                true
            );
            return;
        }

        const idArchivo = `ytpost_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

        try {
            await marcarLeidoSeguro(sock, msg);
            await actualizarPresenciaSegura(sock, chatId, 'composing');

            const postData = await obtenerPostComunidadYoutube(url);

            if (!postData || postData.urls.length === 0) {
                const err = new Error('Publicación sin imágenes ni GIF');
                err.neekoTipo = 'sin_media';
                err.neekoMensaje =
                    '¡Oye! Esa publicación de YouTube no tiene imágenes ni GIFs (parece ser solo texto o un video enlazado), así que Neeko no puede descargarla.';
                throw err;
            }

            const tituloBase = [
                postData.autor ? `*${postData.autor}*` : '',
                postData.caption || 'Publicación de YouTube'
            ]
                .filter(Boolean)
                .join('\n')
                .slice(0, 880);

            if (postData.urls.length === 1) {
                const unica = await descargarImagenBuffer(postData.urls[0], {
                    maxBytes: MAX_GIF_BYTES,
                    timeoutMs: 20_000
                });

                if (!unica) {
                    const err = new Error('No se pudo descargar el archivo de la publicación');
                    err.neekoTipo = 'red';
                    err.neekoMensaje =
                        '¡Ups! Neeko encontró la publicación, pero no pudo descargar el archivo. Intenta de nuevo en un ratito.';
                    throw err;
                }

                if (unica.mimetype === 'image/gif') {
                    await ejecutarEnColaDescarga(async () => {
                        await fs.mkdir(TEMP_DIR, { recursive: true });
                        const rutaGif = path.join(TEMP_DIR, `${idArchivo}.gif`);
                        const rutaMp4 = path.join(TEMP_DIR, `${idArchivo}_wa.mp4`);

                        await fs.writeFile(rutaGif, unica.buffer);
                        await asegurarVideoCompatibleWhatsApp(rutaGif, rutaMp4);
                        await fs.unlink(rutaGif).catch(() => {});

                        const statMp4 = await fs.stat(rutaMp4);
                        if (!statMp4.size) {
                            throw new Error('Error convirtiendo GIF de YouTube a MP4');
                        }

                        await actualizarPresenciaSegura(sock, chatId, 'paused');
                        await sock.sendMessage(
                            chatId,
                            {
                                video: { url: rutaMp4 },
                                mimetype: 'video/mp4',
                                gifPlayback: true,
                                caption: tituloBase
                            },
                            {
                                quoted: msg,
                                mediaUploadTimeoutMs: 180_000
                            }
                        );
                    });
                    return;
                }

                await actualizarPresenciaSegura(sock, chatId, 'paused');
                await enviarAlbumImagenes(sock, chatId, msg, [unica], tituloBase);
                return;
            }

            const seleccion = postData.urls.slice(0, MAX_IMAGES);
            const descargadas = [];

            for (const imgUrl of seleccion) {
                const imgData = await descargarImagenBuffer(imgUrl, { timeoutMs: 20_000 });
                if (imgData) descargadas.push(imgData);
            }

            if (descargadas.length === 0) {
                const err = new Error('Fallo descargando carrusel de YouTube');
                err.neekoTipo = 'red';
                err.neekoMensaje =
                    'Neeko encontró las imágenes de la publicación, pero no logró descargarlas. Intenta de nuevo en un ratito.';
                throw err;
            }

            const notaExtra =
                postData.urls.length > MAX_IMAGES
                    ? `\n\n_Nota: Esta publicación tiene ${postData.urls.length} imágenes; Neeko envió las primeras ${MAX_IMAGES}._`
                    : '';

            await actualizarPresenciaSegura(sock, chatId, 'paused');
            await enviarAlbumImagenes(sock, chatId, msg, descargadas, `${tituloBase}${notaExtra}`);
        } catch (error) {
            await actualizarPresenciaSegura(sock, chatId, 'paused');
            await manejarErrorDescarga(sock, msg, error, {
                plataforma: 'yt',
                contextoLog: 'ytpost'
            });
        } finally {
            try {
                const restos = await fs.readdir(TEMP_DIR);
                for (const nombre of restos) {
                    if (nombre.startsWith(idArchivo)) {
                        await fs.unlink(path.join(TEMP_DIR, nombre)).catch(() => {});
                    }
                }
            } catch {
                // ignorar
            }
        }
    }
};