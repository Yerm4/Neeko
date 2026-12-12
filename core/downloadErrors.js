import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {
    proto,
    generateWAMessage,
    generateWAMessageFromContent
} from '@whiskeysockets/baileys';
import { SETTINGS } from '#config/settings.js';
import { safelyResponse } from '#core/response.js';
import { ColaDescargasLlenaError } from '#core/downloadQueue.js';

const execFileAsync = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const TEMP_IMG_DIR = path.join(os.tmpdir(), 'neeko-ytdlp');

const EXT_IMAGENES = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);
const EXT_VIDEOS = new Set(['.mp4', '.mov', '.webm', '.mkv', '.m4v']);

const RUTAS_RESPALDO_COOKIES = {
    fb: ['config/cookies/fb_cookies.txt', 'fb_cookies.txt'],
    ig: ['config/cookies/ig_cookies.txt', 'ig_cookies.txt'],
    x: ['config/cookies/x_cookies.txt', 'config/x_cookies.txt', 'x_cookies.txt'],
    yt: ['config/cookies/yt_cookies.txt', 'yt_cookies.txt']
};

const COOKIES_SESION_CLAVE = {
    fb: ['c_user', 'xs'],
    ig: ['sessionid'],
    x: ['auth_token'],
    yt: ['SID', 'SAPISID']
};

export async function resolverRutaCookies(plataforma) {
    const configurada = SETTINGS.cookies?.[plataforma];
    const candidatos = [
        ...(configurada ? [configurada] : []),
        ...(RUTAS_RESPALDO_COOKIES[plataforma] || [])
    ];

    for (const rel of [...new Set(candidatos)]) {
        const abs = path.resolve(rel);
        try {
            const stat = await fs.stat(abs);
            if (stat.isFile() && stat.size > 0) {
                return abs;
            }
        } catch {
            // Probar siguiente ruta
        }
    }

    return null;
}

export async function obtenerArgsCookies(plataforma) {
    const ruta = await resolverRutaCookies(plataforma);
    return ruta ? ['--cookies', ruta] : [];
}

export async function diagnosticarCookies(plataforma) {
    const ruta = await resolverRutaCookies(plataforma);
    if (!ruta) {
        return { ok: false, motivo: 'archivo_no_encontrado' };
    }

    const requeridas = COOKIES_SESION_CLAVE[plataforma] || [];
    if (requeridas.length === 0) {
        return { ok: true, motivo: 'sin_validacion_especifica' };
    }

    try {
        const contenido = await fs.readFile(ruta, 'utf8');
        const ahoraSec = Math.floor(Date.now() / 1000);
        const encontradas = new Map();

        for (const linea of contenido.split(/\r?\n/)) {
            const limpia = linea.trim();
            if (!limpia || limpia.startsWith('#')) continue;

            const partes = limpia.split('\t');
            if (partes.length < 7) continue;

            const [, , , , expiresRaw, name, value] = partes;
            if (!requeridas.includes(name) || !value) continue;

            const expires = Number(expiresRaw);
            const vencida = Number.isFinite(expires) && expires > 0 && expires < ahoraSec;
            encontradas.set(name, { vencida });
        }

        const faltantes = requeridas.filter((k) => !encontradas.has(k));
        if (faltantes.length > 0) {
            return { ok: false, motivo: `faltan_cookies_sesion:${faltantes.join(',')}` };
        }

        const vencidas = requeridas.filter((k) => encontradas.get(k)?.vencida);
        if (vencidas.length > 0) {
            return { ok: false, motivo: `cookies_vencidas:${vencidas.join(',')}` };
        }

        return { ok: true, motivo: 'activas' };
    } catch {
        return { ok: false, motivo: 'error_lectura' };
    }
}

export async function construirHeaderCookie(plataforma, dominiosFiltro = []) {
    const ruta = await resolverRutaCookies(plataforma);
    if (!ruta) return '';

    try {
        const contenido = await fs.readFile(ruta, 'utf8');
        const ahoraSec = Math.floor(Date.now() / 1000);
        const pares = [];

        for (const linea of contenido.split(/\r?\n/)) {
            const limpia = linea.trim();
            if (!limpia || limpia.startsWith('#')) continue;

            const partes = limpia.split('\t');
            if (partes.length < 7) continue;

            const [domain, , , , expiresRaw, name, value] = partes;
            const expires = Number(expiresRaw);
            if (Number.isFinite(expires) && expires > 0 && expires < ahoraSec) {
                continue;
            }

            if (dominiosFiltro.length > 0) {
                const domNorm = domain.replace(/^\./, '').toLowerCase();
                const coincide = dominiosFiltro.some(
                    (d) => domNorm === d || domNorm.endsWith(`.${d}`)
                );
                if (!coincide) continue;
            }

            if (name && value !== undefined) {
                pares.push(`${name}=${value}`);
            }
        }

        return pares.join('; ');
    } catch {
        return '';
    }
}

export async function extraerValorCookie(plataforma, nombreCookie, dominiosFiltro = []) {
    const ruta = await resolverRutaCookies(plataforma);
    if (!ruta) return null;

    try {
        const contenido = await fs.readFile(ruta, 'utf8');
        const ahoraSec = Math.floor(Date.now() / 1000);

        for (const linea of contenido.split(/\r?\n/)) {
            const limpia = linea.trim();
            if (!limpia || limpia.startsWith('#')) continue;

            const partes = limpia.split('\t');
            if (partes.length < 7) continue;

            const [domain, , , , expiresRaw, name, value] = partes;
            if (name !== nombreCookie) continue;

            const expires = Number(expiresRaw);
            if (Number.isFinite(expires) && expires > 0 && expires < ahoraSec) {
                continue;
            }

            if (dominiosFiltro.length > 0) {
                const domNorm = domain.replace(/^\./, '').toLowerCase();
                const coincide = dominiosFiltro.some(
                    (d) => domNorm === d || domNorm.endsWith(`.${d}`)
                );
                if (!coincide) continue;
            }

            return value || null;
        }
    } catch {
        // Ignorar
    }

    return null;
}

export async function normalizarImagenParaWhatsApp(buffer, mimetype) {
    const mimeNorm = String(mimetype || '').toLowerCase().trim();
    if (mimeNorm === 'image/jpeg' || mimeNorm === 'image/jpg' || mimeNorm === 'image/png') {
        return {
            buffer,
            mimetype: mimeNorm === 'image/jpg' ? 'image/jpeg' : mimeNorm
        };
    }

    const idTmp = `img_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const rutaIn = path.join(TEMP_IMG_DIR, `${idTmp}.in`);
    const rutaOut = path.join(TEMP_IMG_DIR, `${idTmp}.jpg`);

    try {
        await fs.mkdir(TEMP_IMG_DIR, { recursive: true });
        await fs.writeFile(rutaIn, buffer);
        await execFileAsync(
            'ffmpeg',
            ['-y', '-i', rutaIn, '-frames:v', '1', '-q:v', '2', rutaOut],
            { timeout: 20_000 }
        );
        const jpgBuffer = await fs.readFile(rutaOut);
        if (jpgBuffer.length > 0) {
            return {
                buffer: jpgBuffer,
                mimetype: 'image/jpeg'
            };
        }
    } catch (err) {
        console.warn('[Imagen] No se pudo convertir formato a JPEG:', err?.message || err);
    } finally {
        await fs.unlink(rutaIn).catch(() => {});
        await fs.unlink(rutaOut).catch(() => {});
    }

    return null;
}

export async function descargarImagenBuffer(
    rawUrl,
    { headers = {}, maxBytes = 15 * 1024 * 1024, timeoutMs = 15_000 } = {}
) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const res = await fetch(rawUrl, {
            signal: controller.signal,
            headers: {
                'User-Agent':
                    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                Accept: 'image/jpeg,image/png,image/*;q=0.8',
                ...headers
            }
        });

        if (!res.ok) return null;

        const contentLength = Number(res.headers.get('content-length'));
        if (Number.isFinite(contentLength) && contentLength > maxBytes) {
            return null;
        }

        const contentType = (res.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
        if (!contentType.startsWith('image/')) return null;

        const arrayBuf = await res.arrayBuffer();
        const buffer = Buffer.from(arrayBuf);
        if (!buffer.length || buffer.length > maxBytes) return null;

        if (contentType === 'image/gif') {
            return { buffer, mimetype: 'image/gif' };
        }

        return await normalizarImagenParaWhatsApp(buffer, contentType);
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

export async function ejecutarGalleryDl(
    url,
    {
        plataforma = 'desconocida',
        prefix = 'gdl',
        maxItems = 5,
        maxSizeMb = 25,
        timeoutMs = 90_000
    } = {}
) {
    const idJob = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const jobDir = path.join(TEMP_IMG_DIR, idJob);
    const maxBytes = maxSizeMb * 1024 * 1024;
    const argsCookies = await obtenerArgsCookies(plataforma);

    const videosExportados = [];

    try {
        await fs.mkdir(jobDir, { recursive: true });

        const { stderr } = await execFileAsync(
            'gallery-dl',
            [
                ...argsCookies,
                '--no-mtime',
                '--range',
                `1-${maxItems}`,
                '--filesize-max',
                `${maxSizeMb}M`,
                '--write-info-json',
                '--retries',
                '2',
                '--http-timeout',
                '20',
                '-D',
                jobDir,
                url
            ],
            { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 }
        );

        const entradas = await fs.readdir(jobDir, { recursive: true });
        const metadatos = [];
        for (const nombre of entradas) {
            if (!nombre.endsWith('.json')) continue;
            const st = await fs.stat(path.join(jobDir, nombre)).catch(() => null);
            if (st?.isFile()) {
                metadatos.push({ nombre, mtimeMs: st.mtimeMs });
            }
        }
        metadatos.sort((a, b) => a.mtimeMs - b.mtimeMs);

        let caption = '';
        for (const { nombre } of metadatos) {
            try {
                const rawJson = await fs.readFile(path.join(jobDir, nombre), 'utf8');
                const parsed = JSON.parse(rawJson);
                const texto =
                    parsed?.caption ||
                    parsed?.description ||
                    parsed?.content ||
                    parsed?.title ||
                    '';
                if (typeof texto === 'string' && texto.trim()) {
                    caption = texto.trim();
                    break;
                }
            } catch {
                // Ignorar JSON malformado
            }
        }

        const archivosMedia = [];
        for (const nombre of entradas) {
            if (nombre.endsWith('.json') || nombre.endsWith('.part')) continue;
            const st = await fs.stat(path.join(jobDir, nombre)).catch(() => null);
            if (st?.isFile() && st.size > 0 && st.size <= maxBytes) {
                archivosMedia.push({ nombre, mtimeMs: st.mtimeMs });
            }
        }
        archivosMedia.sort((a, b) => a.mtimeMs - b.mtimeMs);

        const imagenes = [];
        for (const { nombre } of archivosMedia) {
            const rutaCompleta = path.join(jobDir, nombre);
            const ext = path.extname(nombre).toLowerCase();

            if (EXT_IMAGENES.has(ext)) {
                const buffer = await fs.readFile(rutaCompleta);
                if (ext === '.gif') {
                    imagenes.push({ buffer, mimetype: 'image/gif' });
                } else {
                    const mimeOrigen =
                        ext === '.png'
                            ? 'image/png'
                            : ext === '.webp'
                              ? 'image/webp'
                              : 'image/jpeg';
                    const normalizada = await normalizarImagenParaWhatsApp(buffer, mimeOrigen);
                    if (normalizada) {
                        imagenes.push(normalizada);
                    }
                }
            } else if (EXT_VIDEOS.has(ext)) {
                const rutaExportada = path.join(
                    TEMP_IMG_DIR,
                    `${idJob}_vid_${videosExportados.length}${ext}`
                );
                await fs.rename(rutaCompleta, rutaExportada);
                videosExportados.push(rutaExportada);
            }
        }

        if (imagenes.length === 0 && videosExportados.length === 0) {
            const detalleStderr = String(stderr || '').trim();
            const errVacio = new Error(
                detalleStderr || 'gallery-dl no descargó ningún archivo multimedia'
            );
            errVacio.stderr = detalleStderr;
            throw errVacio;
        }

        return {
            imagenes,
            videos: videosExportados,
            caption
        };
    } catch (err) {
        for (const vidPath of videosExportados) {
            await fs.unlink(vidPath).catch(() => {});
        }
        if (err?.code === 'ENOENT') {
            console.warn('[gallery-dl] Binario no encontrado en PATH');
        }
        throw err;
    } finally {
        await fs.rm(jobDir, { recursive: true, force: true }).catch(() => {});
    }
}

async function enviarAlbumNativo(sock, chatId, msg, descargadas, caption) {
    if (!proto?.Message?.AlbumMessage) {
        throw new Error('AlbumMessage no soportado en esta versión de Baileys');
    }

    const userJid = sock.neekoJid || sock.neekoLid || sock.user?.id;
    const associationType = proto.MessageAssociation?.AssociationType?.MEDIA_ALBUM ?? 1;

    const albumMsg = generateWAMessageFromContent(
        chatId,
        {
            messageContextInfo: {
                messageSecret: crypto.randomBytes(32)
            },
            albumMessage: {
                expectedImageCount: descargadas.length,
                expectedVideoCount: 0
            }
        },
        { userJid, quoted: msg }
    );

    await sock.relayMessage(chatId, albumMsg.message, {
        messageId: albumMsg.key.id
    });

    for (let i = 0; i < descargadas.length; i++) {
        const mediaMsg = await generateWAMessage(
            chatId,
            {
                image: descargadas[i].buffer,
                mimetype: descargadas[i].mimetype,
                ...(i === 0 ? { caption } : {})
            },
            {
                userJid,
                upload: sock.waUploadToServer,
                options: { mediaUploadTimeoutMs: 120_000 }
            }
        );

        mediaMsg.message.messageContextInfo = {
            ...(mediaMsg.message.messageContextInfo || {}),
            messageSecret: crypto.randomBytes(32),
            messageAssociation: {
                associationType,
                parentMessageKey: albumMsg.key
            }
        };

        await sock.relayMessage(chatId, mediaMsg.message, {
            messageId: mediaMsg.key.id
        });

        if (i < descargadas.length - 1) {
            await sleep(250);
        }
    }
}

export async function enviarAlbumImagenes(sock, chatId, msg, descargadas, caption) {
    if (!descargadas?.length) return;

    if (descargadas.length === 1) {
        await sock.sendMessage(
            chatId,
            {
                image: descargadas[0].buffer,
                mimetype: descargadas[0].mimetype,
                caption
            },
            {
                quoted: msg,
                mediaUploadTimeoutMs: 120_000
            }
        );
        return;
    }

    try {
        await enviarAlbumNativo(sock, chatId, msg, descargadas, caption);
    } catch (albumErr) {
        console.warn('Fallo álbum nativo, usando envío individual:', albumErr?.message);
        for (let i = 0; i < descargadas.length; i++) {
            await sock.sendMessage(
                chatId,
                {
                    image: descargadas[i].buffer,
                    mimetype: descargadas[i].mimetype,
                    ...(i === 0 ? { caption } : {})
                },
                {
                    ...(i === 0 ? { quoted: msg } : {}),
                    mediaUploadTimeoutMs: 120_000
                }
            );
            if (i < descargadas.length - 1) {
                await sleep(350);
            }
        }
    }
}

function obtenerTextoErrorLimpio(error) {
    const msgSinComando = String(error?.message || '').replace(/^Command failed:[^\n]*\n?/i, '');
    return [
        error?.signal,
        error?.code,
        error?.stderr,
        msgSinComando
    ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
}

export function clasificarErrorDescarga(error) {
    if (error instanceof ColaDescargasLlenaError) {
        return {
            tipo: 'cola_llena',
            mensajeUsuario:
                '¡Uff! Neeko tiene varias descargas en fila ahora mismo. Intenta de nuevo en unos segundos.'
        };
    }

    if (error?.neekoMensaje) {
        return {
            tipo: error.neekoTipo || 'personalizado',
            mensajeUsuario: error.neekoMensaje
        };
    }

    const textoCrudo = obtenerTextoErrorLimpio(error);

    if (
        error?.killed ||
        error?.signal === 'SIGTERM' ||
        error?.code === 'ETIMEDOUT' ||
        error?.code === 'ESOCKETTIMEDOUT' ||
        textoCrudo.includes('timed out') ||
        textoCrudo.includes('read timeout') ||
        textoCrudo.includes('connect timeout') ||
        textoCrudo.includes('socket timeout') ||
        textoCrudo.includes('econnreset')
    ) {
        return {
            tipo: 'timeout',
            mensajeUsuario:
                '¡Uff! El servidor tardó demasiado en responder y Neeko se cansó de esperar. Intenta de nuevo en un ratito.'
        };
    }

    if (
        textoCrudo.includes('429') ||
        textoCrudo.includes('too many requests') ||
        textoCrudo.includes('rate limit')
    ) {
        return {
            tipo: 'rate_limit',
            mensajeUsuario:
                '¡Ay! Esa página le dijo a Neeko que está pidiendo cosas muy rápido. Déjala descansar un par de minutos.'
        };
    }

    if (
        textoCrudo.includes('registered users') ||
        textoCrudo.includes('age-restricted') ||
        textoCrudo.includes('login required') ||
        textoCrudo.includes('loginrequired') ||
        textoCrudo.includes('authenticationerror') ||
        textoCrudo.includes('sign in to confirm') ||
        textoCrudo.includes('use --cookies') ||
        textoCrudo.includes('authentication') ||
        textoCrudo.includes('checkpoint') ||
        textoCrudo.includes('private') ||
        textoCrudo.includes('not authorized') ||
        textoCrudo.includes('401') ||
        textoCrudo.includes('403')
    ) {
        return {
            tipo: 'auth_requerida',
            mensajeUsuario:
                '¡Mmm! Ese enlace es privado, pide iniciar sesión o tiene restricción de edad, así que Neeko no puede entrar ahí.'
        };
    }

    if (
        textoCrudo.includes('no video could be found') ||
        textoCrudo.includes('no video found') ||
        textoCrudo.includes('there is no video in this post') ||
        textoCrudo.includes('no video formats found') ||
        textoCrudo.includes('no suitable extractor')
    ) {
        return {
            tipo: 'sin_media',
            mensajeUsuario:
                '¡Oye! Neeko no encontró ningún video o imagen descargable en ese enlace (puede que sea privado o el enlace no sea válido).'
        };
    }

    if (
        textoCrudo.includes('404') ||
        textoCrudo.includes('not found') ||
        textoCrudo.includes('notfounderror') ||
        textoCrudo.includes('unavailable') ||
        textoCrudo.includes('not available') ||
        textoCrudo.includes('does not exist') ||
        textoCrudo.includes('has been deleted') ||
        textoCrudo.includes('removed')
    ) {
        return {
            tipo: 'no_disponible',
            mensajeUsuario:
                'Neeko buscó por todos lados, ¡pero ese contenido fue borrado o ya no está disponible!'
        };
    }

    if (
        textoCrudo.includes('not available in your country') ||
        textoCrudo.includes('geo-restricted') ||
        textoCrudo.includes('geo restricted')
    ) {
        return {
            tipo: 'geo_bloqueo',
            mensajeUsuario:
                '¡Wacala! Ese contenido está bloqueado en esta región y Neeko no puede verlo.'
        };
    }

    if (
        textoCrudo.includes('drm') ||
        textoCrudo.includes('live event') ||
        textoCrudo.includes('is live')
    ) {
        return {
            tipo: 'no_soportado',
            mensajeUsuario:
                'Ese enlace es una transmisión en vivo o está protegido, así que Neeko no puede descargarlo.'
        };
    }

    if (textoCrudo.includes('unable to download webpage') || textoCrudo.includes('enotfound')) {
        return {
            tipo: 'red',
            mensajeUsuario:
                '¡Ups! Se perdió la conexión con esa página y Neeko no alcanzó a descargar nada. Intenta otra vez.'
        };
    }

    return {
        tipo: 'desconocido',
        mensajeUsuario:
            '¡Ups! Algo se enredó en el camino y Neeko no pudo descargar ese enlace. Revisa que sea público y válido.'
    };
}

export async function manejarErrorDescarga(
    sock,
    msg,
    error,
    { plataforma = 'desconocida', contextoLog = 'descarga' } = {}
) {
    const clasificado = clasificarErrorDescarga(error);

    if (clasificado.tipo !== 'cola_llena') {
        const detalleLog =
            String(error?.stderr || '').trim() ||
            (error?.signal ? `Proceso terminado por señal ${error.signal}` : '') ||
            error?.message ||
            error;
        console.error(`Error en comando ${contextoLog} [${clasificado.tipo}]:`, detalleLog);

        if (clasificado.tipo === 'auth_requerida' || clasificado.tipo === 'sin_media') {
            const diag = await diagnosticarCookies(plataforma);
            if (!diag.ok) {
                console.warn(`[Cookies ${plataforma.toUpperCase()}] Estado: ${diag.motivo}`);
            }
        }
    }

    await safelyResponse(sock, msg, clasificado.mensajeUsuario, true);
}