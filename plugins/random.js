import { marcarLeidoSeguro, actualizarPresenciaSegura, safelyResponse } from '#core/response.js';
import { isSpam } from '#core/cooldown.js';
import { SETTINGS } from '#config/settings.js'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

const cacheAssets = new Map()
async function obtenerBufferAsset(rutaRelativa) {
    if (cacheAssets.has(rutaRelativa)) {
        return cacheAssets.get(rutaRelativa)
    }

    const rutaCompleta = path.resolve("assets", rutaRelativa)
    const buffer = await readFile(rutaCompleta)
    cacheAssets.set(rutaRelativa, buffer)
    return buffer
}

const botName = SETTINGS.botName
const RESPUESTAS_SUELTAS = new Map([
    ['hola', { 
        tipo: "texto",
        texto: `*${botName}*`, 
        citar: false, 
        cooldown: 30 * 60 * 1000 
    }],
    ['tetas', {
        tipo: "audio",
        archivo: 'media/audio/illojuan.mp3',
        mimetype: 'audio/mpeg',
        ptt: false,
        citar: false,
        cooldown: 30 * 60 * 1000
    }],
    ['gato', { 
        tipo: "texto",
        texto: '🐱 miau', 
        citar: false, 
        cooldown: 10 * 60 * 1000 
    }]
    /* ['archivooo', {
        tipo: "documento",
        archivo: "docs/ejemplo.pdf",
        nombreDescarga: "nose.pdf",
        mimetype: "application/pdf",
        texto: "documento enviado",
        citar: true,
        cooldown: 30 * 60 * 1000
    }]
    */
]);

function escapaRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function randomCmd(ctx) {
    const { sock, msg, text, chatId } = ctx;
    const limpio = text.trim().toLowerCase();

    if (!limpio) {
        return false;
    }

    for (const [palabra, regla] of RESPUESTAS_SUELTAS.entries()) {
        // Busca la palabra dentro de cualquier parte del texto (respetando bordes de palabra)
        const regex = new RegExp(`(?:^|[^\\p{L}\\p{N}_])${escapaRegex(palabra)}(?=$|[^\\p{L}\\p{N}_])`, 'iu');

        if (regex.test(limpio)) {
            if (regla.cooldown && isSpam(ctx, `suelto_${palabra}`, regla.cooldown)) {
                return true;
            }

            const tipo = regla?.tipo
            const citar = Boolean(regla?.citar)
            const urlArchivo = regla?.archivo 
            const contenido = regla?.texto;
            const mimetype = regla?.mimetype
            const ptt = Boolean(regla?.ptt)
            if (tipo === "texto") {
                await safelyResponse(sock, msg, contenido, citar);
            }
            if (tipo === "audio") {
                try {
                    await marcarLeidoSeguro(sock, msg)
                    await actualizarPresenciaSegura(sock, chatId, "recording")
                    const bufferAudio = await obtenerBufferAsset(urlArchivo)
                    await actualizarPresenciaSegura(sock, chatId, "paused")
                    await sock.sendMessage(chatId, {
                        audio: bufferAudio,
                        mimetype: mimetype || "audio/mpeg",
                        ptt: ptt
                    }, citar ? { quoted: msg } : {}
                    )
                } catch (error) {
                    await actualizarPresenciaSegura(sock, chatId, "paused")
                    console.log(`Error en random.js: ${error}`)
                }
            }
            if (tipo === "documento") {
                    try {
                            const nombreDescarga = regla?.nombreDescarga
                        await marcarLeidoSeguro(sock, msg)
                        await actualizarPresenciaSegura(sock, chatId, "composing")
                        const bufferDoc = await obtenerBufferAsset(urlArchivo)
                        await actualizarPresenciaSegura(sock, chatId, "paused")
                        await sock.sendMessage(chatId, {
                            document: bufferDoc,
                            fileName: nombreDescarga,
                            mimetype: mimetype,
                            caption: contenido
                        }, citar ? { quoted: msg } : {}
                        )
                    } catch (error) {
                        await actualizarPresenciaSegura(sock, chatId, "paused")
                        console.log(`Error en random.js: ${error}`)
                    }
            }
            return true
        }
    }

    return false;
}