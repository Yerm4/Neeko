import { jidNormalizedUser } from '@whiskeysockets/baileys';
import { safelyResponse } from '#core/response.js';
import {
    normalizarDestino,
    obtenerVariantesUsuario,
    registrarMapeoLidPn
} from '#core/helpers.js';
import { isNeekoAdmin } from '#core/permisos.js';

const ADD_TIMEOUT_MS = 20 * 1000;

function ejecutarAddConTimeout(sock, chatId, jid) {
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
            const err = new Error('ADD_TIMEOUT');
            err.code = 'ADD_TIMEOUT';
            reject(err);
        }, ADD_TIMEOUT_MS);
    });

    return Promise.race([
        sock.groupParticipantsUpdate(chatId, [jid], 'add'),
        timeoutPromise
    ]).finally(() => clearTimeout(timer));
}

export const addCmd = {
    name: 'add',
    triggers: ['!add', '!añadir'],
    cooldown: 5 * 1000,
    onlyAdmin: true,
    onlyGroup: true,

    async execute(ctx) {
        const { sock, msg, chatId, rawText } = ctx;
        const argumento = rawText.trim().split(/\s+/).slice(1).join(' ');
        const objetivo = normalizarDestino(argumento);

        if (!objetivo || !objetivo.endsWith('@s.whatsapp.net')) {
            await safelyResponse(
                sock,
                msg,
                'Escribe un número válido con código de país.\nEjemplo: *!add +58 412-156 9143* o *!add 04121569143*',
                true
            );
            return;
        }

        if (!(await isNeekoAdmin(sock, chatId))) {
            await safelyResponse(
                sock,
                msg,
                'Neeko necesita ser administradora para añadir usuarios al grupo.',
                true
            );
            return;
        }

        try {
            const variantesObjetivo = await obtenerVariantesUsuario(sock, objetivo);
            const meta = await sock.groupMetadata(chatId).catch(() => null);
            const yaEsta = (meta?.participants || []).some((p) => {
                if (p?.lid && p?.phoneNumber) registrarMapeoLidPn(p.lid, p.phoneNumber);
                else if (p?.id && p?.phoneNumber) registrarMapeoLidPn(p.id, p.phoneNumber);
                else if (p?.id && p?.lid) registrarMapeoLidPn(p.lid, p.id);

                const candidatos = [p?.id, p?.phoneNumber, p?.lid]
                    .filter(Boolean)
                    .map(jidNormalizedUser);
                return candidatos.some((jid) => variantesObjetivo.jids.has(jid));
            });

            if (yaEsta) {
                await safelyResponse(sock, msg, 'Esa persona ya está dentro del grupo.', true);
                return;
            }

            const resultado = await ejecutarAddConTimeout(sock, chatId, objetivo);
            const estado = String(resultado?.[0]?.status || '200');

            if (estado === '200') {
                return;
            }

            if (estado === '409') {
                await safelyResponse(sock, msg, 'Esa persona ya está dentro del grupo.', true);
                return;
            }

            if (estado === '403' || estado === '408' || estado === '401') {
                await safelyResponse(
                    sock,
                    msg,
                    'Neeko no pudo añadir a ese usuario por su privacidad o porque acaba de salir del grupo.',
                    true
                );
                return;
            }

            await safelyResponse(
                sock,
                msg,
                'Neeko no pudo añadir a ese usuario por su privacidad o porque el número no es válido.',
                true
            );
        } catch (err) {
            if (err?.code === 'ADD_TIMEOUT' || err?.output?.statusCode === 408) {
                await safelyResponse(
                    sock,
                    msg,
                    'Neeko no pudo añadir a ese usuario por su privacidad.',
                    true
                );
                return;
            }

            console.error('Error al añadir participante:', err);
            await safelyResponse(
                sock,
                msg,
                'Neeko no pudo añadir a ese usuario por su privacidad o porque el número no es válido.',
                true
            );
        }
    }
};