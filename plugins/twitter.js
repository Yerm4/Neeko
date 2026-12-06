import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
    proto,
    generateWAMessage,
    generateWAMessageFromContent,
    prepareWAMessageMedia
} from '@whiskeysockets/baileys';
import { safelyResponse } from '#core/response.js';
import { asegurarVideoCompatibleWhatsApp } from '#core/videoNormalize.js';

const execFileAsync = promisify(execFile);

const MAX_DURATION_SEC = 300; // 5 minutos
const MAX_SIZE_BYTES = 35 * 1024 * 1024; // ~35 MB
const MAX_SIZE_MB = Math.floor(MAX_SIZE_BYTES / (1024 * 1024));
const MAX_IMAGES = 5;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024; // 15 MB por imagen
const TEMP_DIR = path.join(os.tmpdir(), 'neeko-ytdlp');
const COOKIES_PATH = path.resolve('config/x_cookies.txt');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function extraerUrl(texto) {
    const match = texto.match(/https?:\/\/[^\s]+/i);
    return match ? match[0].replace(/[)>.,]+$/, '') : null;
}

function analizarUrlX(urlStr) {
    try {
        const parsed = new URL(urlStr);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;

        const host = parsed.hostname.replace(/^www\.|^mobile\./i, '').toLowerCase();
        if (host !== 'x.com' && host !== 'twitter.com') return null;

        const match = parsed.pathname.match(/^\/[^/]+\/status\/(\d+)/i);
        if (!match) return null;

        return {
            url: urlStr,
            tweetId: match[1]
        };
    } catch {
        return null;
    }
}

async function obtenerArgsCookies() {
    try {
        await fs.access(COOKIES_PATH);
        return ['--cookies', COOKIES_PATH];
    } catch {
        return [];
    }
}

function limpiarTextoTweet(texto) {
    if (!texto || typeof texto !== 'string') return '';
    return texto.replace(/https?:\/\/t\.co\/\w+/gi, '').trim();
}

function optimizarUrlImagenTwitter(rawUrl) {
    try {
        const u = new URL(rawUrl);
        if (u.hostname === 'pbs.twimg.com' && u.pathname.startsWith('/media/')) {
            u.searchParams.set('name', 'orig');
            return u.toString();
        }
    } catch {
        // ignorar
    }
    return rawUrl;
}

async function fetchJsonConTimeout(url, timeoutMs = 8000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, {
            signal: controller.signal,
            headers: {
                'User-Agent': 'Mozilla/5.0 (compatible; NeekoBot/1.0)',
                Accept: 'application/json'
            }
        });
        if (!res.ok) return null;
        return await res.json();
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

async function obtenerImagenesTweet(tweetId) {
    // 1. Intentar con FxTwitter API
    const fxData = await fetchJsonConTimeout(`https://api.fxtwitter.com/status/${tweetId}`);
    const tweet = fxData?.tweet;

    if (tweet) {
        const fotosPrincipales = (tweet.media?.photos || [])
            .map((p) => p?.url)
            .filter(Boolean);

        if (fotosPrincipales.length > 0) {
            return {
                imagenes: fotosPrincipales.slice(0, MAX_IMAGES),
                texto: limpiarTextoTweet(tweet.text)
            };
        }

        const tieneVideoPrincipal = Boolean(tweet.media?.videos?.length);
        if (!tieneVideoPrincipal && tweet.quote) {
            const fotosCitadas = (tweet.quote.media?.photos || [])
                .map((p) => p?.url)
                .filter(Boolean);

            if (fotosCitadas.length > 0) {
                const textoPrincipal = limpiarTextoTweet(tweet.text);
                const textoCitado = limpiarTextoTweet(tweet.quote.text);
                return {
                    imagenes: fotosCitadas.slice(0, MAX_IMAGES),
                    texto: textoPrincipal || textoCitado
                };
            }
        }

        return null;
    }

    // 2. Respaldo con Twitter Syndication
    const token = ((Number(tweetId) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
    const synData = await fetchJsonConTimeout(
        `https://cdn.syndication.twimg.com/tweet-result?id=${tweetId}&token=${token}`
    );

    if (!synData) return null;

    const fotosSyn = (synData.mediaDetails || [])
        .filter((m) => m?.type === 'photo' && m?.media_url_https)
        .map((m) => m.media_url_https);

    if (fotosSyn.length > 0) {
        return {
            imagenes: fotosSyn.slice(0, MAX_IMAGES),
            texto: limpiarTextoTweet(synData.text)
        };
    }

    const tieneVideoSyn = (synData.mediaDetails || []).some(
        (m) => m?.type === 'video' || m?.type === 'animated_gif'
    );

    if (!tieneVideoSyn && synData.quoted_tweet) {
        const fotosCitadasSyn = (synData.quoted_tweet.mediaDetails || [])
            .filter((m) => m?.type === 'photo' && m?.media_url_https)
            .map((m) => m.media_url_https);

        if (fotosCitadasSyn.length > 0) {
            const textoPrincipal = limpiarTextoTweet(synData.text);
            const textoCitado = limpiarTextoTweet(synData.quoted_tweet.text);
            return {
                imagenes: fotosCitadasSyn.slice(0, MAX_IMAGES),
                texto: textoPrincipal || textoCitado
            };
        }
    }

    return null;
}

async function descargarImagenBuffer(rawUrl) {
    const candidatos = [...new Set([optimizarUrlImagenTwitter(rawUrl), rawUrl])];

    for (const url of candidatos) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15_000);
        try {
            const res = await fetch(url, {
                signal: controller.signal,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36'
                }
            });
            if (!res.ok) continue;

            const contentType = res.headers.get('content-type') || 'image/jpeg';
            if (!contentType.startsWith('image/')) continue;

            const arrayBuf = await res.arrayBuffer();
            const buffer = Buffer.from(arrayBuf);
            if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) continue;

            return {
                buffer,
                mimetype: contentType.split(';')[0].trim()
            };
        } catch {
            // probar siguiente variante
        } finally {
            clearTimeout(timer);
        }
    }

    return null;
}

/**
 * Envía 2 o más imágenes agrupadas en un álbum nativo de WhatsApp (albumMessage).
 */
async function enviarAlbumNativo(sock, chatId, msg, descargadas, caption) {
    if (!proto?.Message?.AlbumMessage) {
        throw new Error('AlbumMessage no soportado en esta versión de Baileys');
    }

    const userJid = sock.neekoJid || sock.user?.id;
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
                upload: sock.waUploadToServer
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

export const twitterCmd = {
    name: 'x',
    triggers: ['!x', '!tw', '!twitter'],
    cooldown: 10 * 1000,
    onlyAdmin: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg, chatId, rawText } = ctx;
        const urlRaw = extraerUrl(rawText);
        const infoUrl = urlRaw ? analizarUrlX(urlRaw) : null;

        if (!infoUrl) {
            await safelyResponse(
                sock,
                msg,
                'Envía un enlace válido de X (Twitter). Ejemplo: *!x https://x.com/usuario/status/123456789*',
                true
            );
            return;
        }

        const { url, tweetId } = infoUrl;
        await fs.mkdir(TEMP_DIR, { recursive: true });
        const idArchivo = `x_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const plantillaSalida = path.join(TEMP_DIR, `${idArchivo}.%(ext)s`);

        try {
            await sock.readMessages([msg.key]);
            await sock.sendPresenceUpdate('composing', chatId);

            // 1. Verificar primero si el post (o su cita si no tiene media) contiene fotos
            const packImagenes = await obtenerImagenesTweet(tweetId);
            if (packImagenes && packImagenes.imagenes.length > 0) {
                const descargadas = [];
                for (const imgUrl of packImagenes.imagenes) {
                    const imgData = await descargarImagenBuffer(imgUrl);
                    if (imgData) descargadas.push(imgData);
                }

                if (descargadas.length > 0) {
                    const caption = (packImagenes.texto || 'Imagen de X').slice(0, 1000);
                    await sock.sendPresenceUpdate('paused', chatId);

                    if (descargadas.length === 1) {
                        await sock.sendMessage(
                            chatId,
                            {
                                image: descargadas[0].buffer,
                                mimetype: descargadas[0].mimetype,
                                caption
                            },
                            { quoted: msg }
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
                                i === 0 ? { quoted: msg } : undefined
                            );
                            if (i < descargadas.length - 1) {
                                await sleep(350);
                            }
                        }
                    }
                    return;
                }
            }

            // 2. Si no tiene imágenes (o es video/GIF), continuar con yt-dlp + ffmpeg
            const cookiesArgs = await obtenerArgsCookies();

            const { stdout: infoRaw } = await execFileAsync(
                'yt-dlp',
                [
                    ...cookiesArgs,
                    '--playlist-items', '1',
                    '--no-warnings',
                    '--socket-timeout', '15',
                    '--print', '%(duration)s\t%(filesize,filesize_approx)s\t%(title)s',
                    url
                ],
                { timeout: 25_000, maxBuffer: 10 * 1024 * 1024 }
            );

            const lineaMeta = (infoRaw || '').trim().split('\n').pop() || '';
            const [durRaw = '', sizeRaw = '', tituloRaw = ''] = lineaMeta.split('\t');

            const duracion = Number(durRaw);
            if (Number.isFinite(duracion) && duracion > MAX_DURATION_SEC) {
                await sock.sendPresenceUpdate('paused', chatId);
                await safelyResponse(
                    sock,
                    msg,
                    `El video dura *${Math.round(duracion)}s* y el límite es de *${MAX_DURATION_SEC}s* (5 minutos).`,
                    true
                );
                return;
            }

            const tamanoEstimado = Number(sizeRaw);
            if (Number.isFinite(tamanoEstimado) && tamanoEstimado > MAX_SIZE_BYTES) {
                const mb = (tamanoEstimado / (1024 * 1024)).toFixed(1);
                await sock.sendPresenceUpdate('paused', chatId);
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
                    ...cookiesArgs,
                    '--playlist-items', '1',
                    '--socket-timeout', '15',
                    '--max-filesize', `${MAX_SIZE_MB}M`,
                    '-f', 'bestvideo[height<=720][vcodec^=avc]+bestaudio[acodec^=mp4a]/best[height<=720][vcodec^=avc][acodec^=mp4a]/bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/best[height<=720][ext=mp4]/best[height<=720]/best',
                    '--merge-output-format', 'mp4',
                    '-o', plantillaSalida,
                    url
                ],
                { timeout: 120_000, maxBuffer: 10 * 1024 * 1024 }
            );

            const archivos = await fs.readdir(TEMP_DIR);
            const archivoDescargado = archivos.find(
                (f) => f.startsWith(`${idArchivo}.`) && !f.includes('_wa.')
            );

            if (!archivoDescargado) {
                await sock.sendPresenceUpdate('paused', chatId);
                await safelyResponse(
                    sock,
                    msg,
                    `No se generó el archivo (puede superar los *${MAX_SIZE_MB} MB* o requerir inicio de sesión).`,
                    true
                );
                return;
            }

            const rutaOriginal = path.join(TEMP_DIR, archivoDescargado);
            const statOriginal = await fs.stat(rutaOriginal);

            if (statOriginal.size > MAX_SIZE_BYTES) {
                await sock.sendPresenceUpdate('paused', chatId);
                await safelyResponse(
                    sock,
                    msg,
                    `El archivo pesa *${(statOriginal.size / (1024 * 1024)).toFixed(1)} MB* y supera el límite de *${MAX_SIZE_MB} MB*.`,
                    true
                );
                return;
            }

            const rutaNormalizada = path.join(TEMP_DIR, `${idArchivo}_wa.mp4`);
            const { hasAudio } = await asegurarVideoCompatibleWhatsApp(
                rutaOriginal,
                rutaNormalizada
            );
            const esGif = !hasAudio;

            const statFinal = await fs.stat(rutaNormalizada);
            if (!statFinal.size || statFinal.size > MAX_SIZE_BYTES) {
                await sock.sendPresenceUpdate('paused', chatId);
                await safelyResponse(
                    sock,
                    msg,
                    `El archivo final no es válido o supera el límite de *${MAX_SIZE_MB} MB*.`,
                    true
                );
                return;
            }

            const titulo = (tituloRaw && tituloRaw !== 'NA' ? tituloRaw : esGif ? 'GIF de X' : 'Video de X').slice(0, 120);
            const bufferFinal = await fs.readFile(rutaNormalizada);

            await sock.sendPresenceUpdate('paused', chatId);
            await sock.sendMessage(
                chatId,
                {
                    video: bufferFinal,
                    mimetype: 'video/mp4',
                    gifPlayback: esGif,
                    caption: titulo
                },
                { quoted: msg }
            );
        } catch (error) {
            console.error('Error en comando x:', error?.stderr || error);
            await sock.sendPresenceUpdate('paused', chatId);
            await safelyResponse(
                sock,
                msg,
                'No pude descargar ese contenido de X. Verifica que el post sea público y contenga imagen, video o GIF.',
                true
            );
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

// ============================================================================
// BLOQUE TEMPORAL DE PRUEBA (!testx) - CARRUSEL INTERACTIVO (BORRAR LUEGO)
// ============================================================================
export const testXCmd = {
    name: 'testx',
    triggers: ['!testx'],
    cooldown: 5 * 1000,
    onlyAdmin: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg, chatId, rawText } = ctx;
        const urlRaw = extraerUrl(rawText);
        const infoUrl = urlRaw ? analizarUrlX(urlRaw) : null;

        if (!infoUrl) {
            await safelyResponse(
                sock,
                msg,
                'Uso de prueba: *!testx https://x.com/usuario/status/123456789*',
                true
            );
            return;
        }

        const { url, tweetId } = infoUrl;

        try {
            await sock.readMessages([msg.key]);
            await sock.sendPresenceUpdate('composing', chatId);

            const packImagenes = await obtenerImagenesTweet(tweetId);
            if (!packImagenes || packImagenes.imagenes.length === 0) {
                await sock.sendPresenceUpdate('paused', chatId);
                await safelyResponse(
                    sock,
                    msg,
                    'Ese post de X no tiene imágenes (o es solo video/texto).',
                    true
                );
                return;
            }

            const descargadas = [];
            for (const imgUrl of packImagenes.imagenes) {
                const imgData = await descargarImagenBuffer(imgUrl);
                if (imgData) descargadas.push(imgData);
            }

            if (!descargadas.length) {
                await sock.sendPresenceUpdate('paused', chatId);
                await safelyResponse(sock, msg, 'No pude descargar las imágenes del tweet.', true);
                return;
            }

            const caption = (packImagenes.texto || 'Imágenes de X').slice(0, 900);
            const cards = [];

            for (let i = 0; i < descargadas.length; i++) {
                const media = await prepareWAMessageMedia(
                    { image: descargadas[i].buffer },
                    { upload: sock.waUploadToServer }
                );

                cards.push({
                    header: proto.Message.InteractiveMessage.Header.create({
                        title: `Imagen ${i + 1} de ${descargadas.length}`,
                        subtitle: '',
                        hasMediaAttachment: true,
                        imageMessage: media.imageMessage
                    }),
                    body: proto.Message.InteractiveMessage.Body.create({
                        text: i === 0 ? caption : `Foto ${i + 1} / ${descargadas.length}`
                    }),
                    footer: proto.Message.InteractiveMessage.Footer.create({
                        text: 'X / Twitter'
                    }),
                    nativeFlowMessage: proto.Message.InteractiveMessage.NativeFlowMessage.create({
                        buttons: [
                            {
                                name: 'cta_url',
                                buttonParamsJson: JSON.stringify({
                                    display_text: 'Abrir en X',
                                    url,
                                    merchant_url: url
                                })
                            }
                        ]
                    })
                });
            }

            const userJid = sock.neekoJid || sock.user?.id;
            const carouselMsg = generateWAMessageFromContent(
                chatId,
                {
                    viewOnceMessage: {
                        message: {
                            messageContextInfo: {
                                deviceListMetadata: {},
                                deviceListMetadataVersion: 2
                            },
                            interactiveMessage: proto.Message.InteractiveMessage.create({
                                body: proto.Message.InteractiveMessage.Body.create({
                                    text: caption
                                }),
                                footer: proto.Message.InteractiveMessage.Footer.create({
                                    text: `${descargadas.length} ${descargadas.length === 1 ? 'imagen' : 'imágenes'}`
                                }),
                                header: proto.Message.InteractiveMessage.Header.create({
                                    hasMediaAttachment: false
                                }),
                                carouselMessage: proto.Message.InteractiveMessage.CarouselMessage.create({
                                    cards
                                })
                            })
                        }
                    }
                },
                { userJid, quoted: msg }
            );

            await sock.sendPresenceUpdate('paused', chatId);
            await sock.relayMessage(chatId, carouselMsg.message, {
                messageId: carouselMsg.key.id
            });
        } catch (error) {
            console.error('Error en comando testx:', error);
            await sock.sendPresenceUpdate('paused', chatId);
            await safelyResponse(
                sock,
                msg,
                `Error enviando carrusel de prueba: ${error?.message || 'desconocido'}`,
                true
            );
        }
    }
};