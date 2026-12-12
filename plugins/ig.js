import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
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
    obtenerArgsCookies,
    construirHeaderCookie,
    extraerValorCookie,
    descargarImagenBuffer,
    enviarAlbumImagenes,
    manejarErrorDescarga
} from '#core/downloadErrors.js';

const execFileAsync = promisify(execFile);

const MAX_DURATION_SEC = 120; // 2 minutos
const MAX_SIZE_BYTES = 25 * 1024 * 1024; // ~25 MB
const MAX_SIZE_MB = Math.floor(MAX_SIZE_BYTES / (1024 * 1024));
const MAX_IMAGES = 5;
const TEMP_DIR = path.join(os.tmpdir(), 'neeko-ytdlp');

function extraerUrl(texto) {
    const match = texto.match(/https?:\/\/[^\s]+/i);
    return match ? match[0].replace(/[)>.,]+$/, '') : null;
}

function analizarUrlInstagram(urlStr) {
    try {
        const parsed = new URL(urlStr);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;

        const host = parsed.hostname.replace(/^www\.|^m\./i, '').toLowerCase();
        if (host !== 'instagram.com' && !host.endsWith('.instagram.com')) {
            return null;
        }

        const match = parsed.pathname.match(/^\/(?:reel|reels|p|tv|share\/(?:reel|p))\/([^/?#]+)/i);
        if (!match) return null;

        return {
            url: urlStr,
            shortcode: match[1]
        };
    } catch {
        return null;
    }
}

function shortcodeToMediaId(shortcode) {
    if (!shortcode || typeof shortcode !== 'string') return null;
    const limpio = shortcode.slice(0, 11);
    const alfabeto = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    let id = 0n;

    for (const ch of limpio) {
        const idx = alfabeto.indexOf(ch);
        if (idx === -1) return null;
        id = id * 64n + BigInt(idx);
    }

    return id > 0n ? id.toString() : null;
}

function esErrorSinVideoIg(error) {
    const detalle = `${error?.stderr || ''} ${error?.message || ''}`.toLowerCase();
    return (
        detalle.includes('there is no video in this post') ||
        detalle.includes('no video formats found')
    );
}

function extraerShortcodesSlidesDesdeStderr(stderr, shortcodePrincipal) {
    const texto = String(stderr || '');
    const codes = [];
    for (const m of texto.matchAll(/\[Instagram\]\s+([A-Za-z0-9_-]{6,20}):\s+No video formats found/gi)) {
        const code = m[1];
        if (code && code !== shortcodePrincipal && !codes.includes(code)) {
            codes.push(code);
        }
    }
    return codes;
}

function extraerMejorCandidatoIg(item) {
    const candidatos = item?.image_versions2?.candidates;
    if (Array.isArray(candidatos) && candidatos.length > 0) {
        const ordenados = [...candidatos].sort(
            (a, b) => (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0)
        );
        if (ordenados[0]?.url) return ordenados[0].url;
    }

    const resources = item?.display_resources;
    if (Array.isArray(resources) && resources.length > 0) {
        const ordenados = [...resources].sort(
            (a, b) => (b.config_width || 0) - (a.config_width || 0)
        );
        if (ordenados[0]?.src) return ordenados[0].src;
    }

    return item?.display_url || null;
}

function extraerMediaDeItemIg(item) {
    if (!item || typeof item !== 'object') return null;

    const caption =
        item?.caption?.text ||
        item?.edge_media_to_caption?.edges?.[0]?.node?.text ||
        '';

    if (Array.isArray(item.carousel_media) && item.carousel_media.length > 0) {
        const urls = item.carousel_media
            .map((slide) => extraerMejorCandidatoIg(slide))
            .filter(Boolean);
        if (urls.length > 0) {
            return { imagenes: [...new Set(urls)], caption };
        }
    }

    if (Array.isArray(item?.edge_sidecar_to_children?.edges) && item.edge_sidecar_to_children.edges.length > 0) {
        const urls = item.edge_sidecar_to_children.edges
            .map((e) => extraerMejorCandidatoIg(e?.node))
            .filter(Boolean);
        if (urls.length > 0) {
            return { imagenes: [...new Set(urls)], caption };
        }
    }

    const unica = extraerMejorCandidatoIg(item);
    if (unica) {
        return { imagenes: [unica], caption };
    }

    return null;
}

function buscarItemMediaEnJsonIg(nodo, shortcodeObjetivo, visitados = new Set()) {
    if (!nodo || typeof nodo !== 'object') return null;
    if (visitados.has(nodo)) return null;
    visitados.add(nodo);

    const coincideCode =
        !shortcodeObjetivo ||
        nodo.code === shortcodeObjetivo ||
        nodo.shortcode === shortcodeObjetivo;

    if (
        (Array.isArray(nodo.carousel_media) && nodo.carousel_media.length > 0) ||
        (Array.isArray(nodo?.edge_sidecar_to_children?.edges) && nodo.edge_sidecar_to_children.edges.length > 0) ||
        ((nodo.image_versions2?.candidates || nodo.display_url) && coincideCode)
    ) {
        const extraido = extraerMediaDeItemIg(nodo);
        if (extraido) return extraido;
    }

    if (Array.isArray(nodo)) {
        for (const el of nodo) {
            const hallado = buscarItemMediaEnJsonIg(el, shortcodeObjetivo, visitados);
            if (hallado) return hallado;
        }
        return null;
    }

    for (const val of Object.values(nodo)) {
        if (val && typeof val === 'object') {
            const hallado = buscarItemMediaEnJsonIg(val, shortcodeObjetivo, visitados);
            if (hallado) return hallado;
        }
    }

    return null;
}

async function obtenerPostIndividualIg(shortcode, urlPost, headersBase) {
    const mediaId = shortcodeToMediaId(shortcode);

    // 1. Endpoint web privado /api/v1/media/{mediaId}/info/
    if (mediaId) {
        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 15_000);

            const resApi = await fetch(`https://www.instagram.com/api/v1/media/${mediaId}/info/`, {
                signal: controller.signal,
                headers: {
                    ...headersBase,
                    Accept: 'application/json',
                    'X-IG-App-ID': '936619743392459',
                    'X-ASBD-ID': '129477',
                    'X-IG-WWW-Claim': '0',
                    'X-Requested-With': 'XMLHttpRequest',
                    'Sec-Fetch-Site': 'same-origin',
                    'Sec-Fetch-Mode': 'cors'
                }
            });
            clearTimeout(timer);

            if (resApi.ok) {
                const json = await resApi.json();
                const item = json?.items?.[0];
                const extraido = extraerMediaDeItemIg(item);
                if (extraido) {
                    return extraido;
                }
            }
        } catch {
            // Continuar con HTML
        }
    }

    // 2. HTML autenticado: bloques JSON embebidos (data-sjs / Polaris)
    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 18_000);

        const resHtml = await fetch(urlPost, {
            signal: controller.signal,
            redirect: 'follow',
            headers: {
                ...headersBase,
                Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
            }
        });
        clearTimeout(timer);

        if (!resHtml.ok) return null;
        const html = await resHtml.text();

        const scriptRegex = /<script[^>]+type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi;
        let match;
        while ((match = scriptRegex.exec(html)) !== null) {
            const contenido = match[1]?.trim();
            if (
                !contenido ||
                (!contenido.includes('carousel_media') &&
                    !contenido.includes('edge_sidecar_to_children') &&
                    !contenido.includes('image_versions2') &&
                    !contenido.includes('display_url'))
            ) {
                continue;
            }

            try {
                const parsed = JSON.parse(contenido);
                const hallado = buscarItemMediaEnJsonIg(parsed, shortcode);
                if (hallado) {
                    return hallado;
                }
            } catch {
                // Ignorar bloque JSON no válido
            }
        }

        // 3. Respaldo og:image si no es el asset estático genérico de Instagram
        const ogMatch = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i);
        if (ogMatch?.[1] && !ogMatch[1].includes('static.cdninstagram.com')) {
            return {
                imagenes: [ogMatch[1].replace(/&amp;/g, '&')],
                caption: ''
            };
        }
    } catch {
        // Ignorar
    }

    return null;
}

async function obtenerImagenesPostInstagram(shortcode, urlPost, slideShortcodes = []) {
    const cookieHeader = await construirHeaderCookie('ig', ['instagram.com']);
    const csrfToken = await extraerValorCookie('ig', 'csrftoken', ['instagram.com']);

    const headersBase = {
        'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
        Referer: `https://www.instagram.com/p/${shortcode}/`,
        ...(csrfToken ? { 'X-CSRFToken': csrfToken } : {}),
        ...(cookieHeader ? { Cookie: cookieHeader } : {})
    };

    // Intentar primero sobre el post principal
    const principal = await obtenerPostIndividualIg(shortcode, urlPost, headersBase);
    if (principal && principal.imagenes.length > 0) {
        if (principal.imagenes.length > 1 || slideShortcodes.length <= 1) {
            return principal;
        }
    }

    // Si yt-dlp ya listó los shortcodes hijos del carrusel, consultar cada diapositiva (hasta 5)
    if (slideShortcodes.length > 0) {
        const urlsSlides = [];
        let caption = principal?.caption || '';

        for (const childCode of slideShortcodes.slice(0, MAX_IMAGES)) {
            const childUrl = `https://www.instagram.com/p/${childCode}/`;
            const childData = await obtenerPostIndividualIg(childCode, childUrl, headersBase);
            if (childData?.imagenes?.[0]) {
                urlsSlides.push(childData.imagenes[0]);
                if (!caption && childData.caption) {
                    caption = childData.caption;
                }
            }
        }

        if (urlsSlides.length > 0) {
            return {
                imagenes: [...new Set(urlsSlides)],
                totalReal: Math.max(urlsSlides.length, slideShortcodes.length),
                caption
            };
        }
    }

    return principal;
}

export const igCmd = {
    name: 'ig',
    triggers: ['!ig', '!insta', '!reel'],
    cooldown: 10 * 1000,
    onlyAuthorized: false,
    onlyGroup: false,
    onlyPrivate: false,

    async execute(ctx) {
        const { sock, msg, chatId, rawText } = ctx;
        const urlRaw = extraerUrl(rawText);
        const infoUrl = urlRaw ? analizarUrlInstagram(urlRaw) : null;

        if (!infoUrl) {
            await safelyResponse(
                sock,
                msg,
                'Envía un enlace de Instagram válido. Ejemplo: *!ig https://www.instagram.com/reel/...*',
                true
            );
            return;
        }

        const { url, shortcode } = infoUrl;
        const idArchivo = `ig_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const plantillaSalida = path.join(TEMP_DIR, `${idArchivo}.%(ext)s`);

        try {
            await marcarLeidoSeguro(sock, msg);

            await ejecutarEnColaDescarga(async () => {
                await fs.mkdir(TEMP_DIR, { recursive: true });
                await actualizarPresenciaSegura(sock, chatId, 'composing');

                const argsCookies = await obtenerArgsCookies('ig');
                let infoRaw = '';

                try {
                    const resMeta = await execFileAsync(
                        'yt-dlp',
                        [
                            '--no-playlist',
                            '--no-warnings',
                            '--socket-timeout',
                            '30',
                            ...argsCookies,
                            '--print',
                            '%(duration)s\t%(filesize,filesize_approx)s\t%(title)s',
                            url
                        ],
                        { timeout: 60_000, maxBuffer: 10 * 1024 * 1024 }
                    );
                    infoRaw = resMeta.stdout || '';
                } catch (errMeta) {
                    if (esErrorSinVideoIg(errMeta)) {
                        const slideCodes = extraerShortcodesSlidesDesdeStderr(errMeta?.stderr, shortcode);
                        const packFotos = await obtenerImagenesPostInstagram(shortcode, url, slideCodes);

                        if (packFotos && packFotos.imagenes.length > 0) {
                            const totalImagenes = packFotos.totalReal || packFotos.imagenes.length;
                            const seleccion = packFotos.imagenes.slice(0, MAX_IMAGES);
                            const descargadas = [];

                            for (const imgUrl of seleccion) {
                                const imgData = await descargarImagenBuffer(imgUrl);
                                if (imgData) descargadas.push(imgData);
                            }

                            if (descargadas.length > 0) {
                                const notaExtra =
                                    totalImagenes > MAX_IMAGES
                                        ? `\n\n_Nota: Esta publicación tiene ${totalImagenes} imágenes; Neeko envió las primeras ${MAX_IMAGES}._`
                                        : '';
                                const caption = `${(packFotos.caption || 'Imagen de Instagram').slice(0, 900)}${notaExtra}`;

                                await actualizarPresenciaSegura(sock, chatId, 'paused');
                                await enviarAlbumImagenes(sock, chatId, msg, descargadas, caption);
                                return;
                            }
                        }
                    }

                    throw errMeta;
                }

                const lineaMeta = infoRaw.trim().split('\n').pop() || '';
                const [durRaw = '', sizeRaw = '', tituloRaw = ''] = lineaMeta.split('\t');

                const duracion = Number(durRaw);
                if (Number.isFinite(duracion) && duracion > MAX_DURATION_SEC) {
                    await actualizarPresenciaSegura(sock, chatId, 'paused');
                    await safelyResponse(
                        sock,
                        msg,
                        `El video dura *${Math.round(duracion)}s* y el límite es de *${MAX_DURATION_SEC}s* (${MAX_DURATION_SEC / 60} min).`,
                        true
                    );
                    return;
                }

                const tamanoEstimado = Number(sizeRaw);
                if (Number.isFinite(tamanoEstimado) && tamanoEstimado > MAX_SIZE_BYTES) {
                    const mb = (tamanoEstimado / (1024 * 1024)).toFixed(1);
                    await actualizarPresenciaSegura(sock, chatId, 'paused');
                    await safelyResponse(
                        sock,
                        msg,
                        `El video pesa aprox. *${mb} MB* y el límite es de *${MAX_SIZE_MB} MB*.`,
                        true
                    );
                    return;
                }

                await execFileAsync(
                    'yt-dlp',
                    [
                        '--no-playlist',
                        '--socket-timeout',
                        '30',
                        ...argsCookies,
                        '--max-filesize',
                        `${MAX_SIZE_MB}M`,
                        '-f',
                        'bestvideo[height<=720][vcodec^=avc]+bestaudio[acodec^=mp4a]/best[height<=720][vcodec^=avc][acodec^=mp4a]/bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/best[height<=720][ext=mp4]/best[height<=720]/best',
                        '--merge-output-format',
                        'mp4',
                        '-o',
                        plantillaSalida,
                        url
                    ],
                    { timeout: 90_000, maxBuffer: 10 * 1024 * 1024 }
                );

                const archivos = await fs.readdir(TEMP_DIR);
                const archivoDescargado = archivos.find((f) => f.startsWith(`${idArchivo}.`));

                if (!archivoDescargado) {
                    await actualizarPresenciaSegura(sock, chatId, 'paused');
                    await safelyResponse(
                        sock,
                        msg,
                        `No se descargó el video de Instagram (puede superar los *${MAX_SIZE_MB} MB* o requerir sesión).`,
                        true
                    );
                    return;
                }

                const rutaBruta = path.join(TEMP_DIR, archivoDescargado);
                const rutaFinal = path.join(TEMP_DIR, `${idArchivo}_wa.mp4`);

                await asegurarVideoCompatibleWhatsApp(rutaBruta, rutaFinal);
                await fs.unlink(rutaBruta).catch(() => {});

                const stat = await fs.stat(rutaFinal);
                if (stat.size > MAX_SIZE_BYTES) {
                    await fs.unlink(rutaFinal).catch(() => {});
                    await actualizarPresenciaSegura(sock, chatId, 'paused');
                    await safelyResponse(
                        sock,
                        msg,
                        `El archivo pesa *${(stat.size / (1024 * 1024)).toFixed(1)} MB* y supera el límite de *${MAX_SIZE_MB} MB*.`,
                        true
                    );
                    return;
                }

                const titulo = (tituloRaw && tituloRaw !== 'NA' ? tituloRaw : 'Instagram Video').slice(0, 120);

                await actualizarPresenciaSegura(sock, chatId, 'paused');
                await sock.sendMessage(
                    chatId,
                    {
                        video: { url: rutaFinal },
                        mimetype: 'video/mp4',
                        caption: titulo
                    },
                    {
                        quoted: msg,
                        mediaUploadTimeoutMs: 180_000
                    }
                );
            });
        } catch (error) {
            await actualizarPresenciaSegura(sock, chatId, 'paused');
            await manejarErrorDescarga(sock, msg, error, {
                plataforma: 'ig',
                contextoLog: 'ig'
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