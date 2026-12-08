import { jidNormalizedUser } from '@whiskeysockets/baileys';
import { safelyResponse, marcarLeidoSeguro, actualizarPresenciaSegura } from '#core/response.js';
import {
    getContextInfo,
    normalizarDestino,
    obtenerVariantesUsuario,
    registrarMapeoLidPn
} from '#core/helpers.js';
import { obtenerInfoGrupo } from '#core/groupEvents.js';

const PFP_CACHE_TTL_MS = 60 * 1000;
const pfpCache = new Map();

export function obtenerObjetivoFoto(sock, msg, chatId, rawText = '') {
    const ctxInfo = getContextInfo(msg);

    const mencionados = ctxInfo?.mentionedJid;
    if (Array.isArray(mencionados) && mencionados.length > 0) {
        return {
            jid: jidNormalizedUser(mencionados[0]),
            esExterno: false
        };
    }

    const argsTexto = rawText.trim().split(/\s+/).slice(1).join(' ');
    if (argsTexto) {
        const jidNumero = normalizarDestino(argsTexto);
        if (!jidNumero) {
            return {
                error: 'Número o JID inválido.\nEjemplo: *!pfp 584121234567* o *!pfp +58 412-123 4567*'
            };
        }
        return {
            jid: jidNumero,
            esExterno: true
        };
    }

    if (ctxInfo?.quotedMessage) {
        const citado = ctxInfo.participant || (!chatId.endsWith('@g.us') ? chatId : null);
        if (citado) {
            return {
                jid: jidNormalizedUser(citado),
                esExterno: false
            };
        }
    }

    const remitente = msg.key?.fromMe
        ? (sock.neekoJid || sock.neekoLid || sock.user?.id)
        : (msg.key?.participant || msg.participant || chatId);

    return remitente
        ? { jid: jidNormalizedUser(remitente), esExterno: false }
        : { error: 'No pude identificar el usuario objetivo.' };
}

export async function extraerFotoPerfil(sock, jid) {
    const now = Date.now();
    const cached = pfpCache.get(jid);
    if (cached && now < cached.expiresAt) {
        return cached.url;
    }

    let url = null;
    try {
        url = await sock.profilePictureUrl(jid, 'image');
    } catch (err) {
        const status = err?.data || err?.output?.statusCode;
        if (status !== 401 && status !== 404) {
            try {
                url = await sock.profilePictureUrl(jid, 'preview');
            } catch {
                url = null;
            }
        }
    }

    pfpCache.set(jid, { url, expiresAt: now + PFP_CACHE_TTL_MS });
    return url;
}

export const pfpCmd = {
    name: 'pfp',
    triggers: ['!pfp', '!pfpnum', '!avatar', '!foto'],
    cooldown: 5 * 1000,
    onlyAuthorized: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg, chatId, rawText } = ctx;
        const objetivo = obtenerObjetivoFoto(sock, msg, chatId, rawText);

        if (objetivo.error) {
            await safelyResponse(sock, msg, objetivo.error, true);
            return;
        }

        const { jid: targetJid, esExterno } = objetivo;

        try {
            await marcarLeidoSeguro(sock, msg);
            await actualizarPresenciaSegura(sock, chatId, 'composing');

            const candidatosSet = new Set([targetJid]);
            const variantes = await obtenerVariantesUsuario(sock, targetJid);
            for (const v of variantes.jids) candidatosSet.add(v);

            if (chatId.endsWith('@g.us')) {
                const infoGrupo = await obtenerInfoGrupo(sock, chatId);
                for (const p of infoGrupo?.participants || []) {
                    if (!p?.id) continue;
                    if (p.lid && p.phoneNumber) registrarMapeoLidPn(p.lid, p.phoneNumber);
                    else if (p.id && p.phoneNumber) registrarMapeoLidPn(p.id, p.phoneNumber);
                    else if (p.id && p.lid) registrarMapeoLidPn(p.lid, p.id);

                    const varsMiembro = [p.id, p.lid, p.phoneNumber]
                        .filter(Boolean)
                        .map(jidNormalizedUser);

                    if (varsMiembro.some((id) => candidatosSet.has(id))) {
                        for (const id of varsMiembro) candidatosSet.add(id);
                    }
                }
            }

            // Prioriza @s.whatsapp.net antes que @lid para evitar consultas redundantes
            const candidatosOrdenados = [...candidatosSet].sort((a, b) => {
                const aPn = a.endsWith('@s.whatsapp.net') ? 0 : 1;
                const bPn = b.endsWith('@s.whatsapp.net') ? 0 : 1;
                return aPn - bPn;
            });

            let fotoUrl = null;
            for (const candidatoJid of candidatosOrdenados) {
                fotoUrl = await extraerFotoPerfil(sock, candidatoJid);
                if (fotoUrl) break;
            }

            await actualizarPresenciaSegura(sock, chatId, 'paused');

            if (!fotoUrl) {
                await safelyResponse(
                    sock,
                    msg,
                    'No pude obtener la foto de perfil (no existe el número, no tiene foto o su privacidad está restringida).',
                    true
                );
                return;
            }

            const numero = targetJid.split('@')[0];

            await sock.sendMessage(
                chatId,
                {
                    image: { url: fotoUrl },
                    caption: esExterno ? `Foto de perfil de +${numero}` : `Foto de perfil de @${numero}`,
                    ...(esExterno ? {} : { mentions: [targetJid] })
                },
                { quoted: msg }
            );
        } catch (error) {
            console.error('Error en comando !pfp:', error);
            await actualizarPresenciaSegura(sock, chatId, 'paused');
            await safelyResponse(sock, msg, 'Ocurrió un error al intentar descargar la foto de perfil.', true);
        }
    }
};