import { isSpam } from '#core/cooldown.js';
import {
    isAuthorized,
    isBotAdmin,
    responderNoAutorizado
} from '#core/permisos.js';
import { safelyResponse } from '#core/response.js';
import { isUserMuted } from '#core/mute.js';
import { obtenerVariantesUsuario } from '#core/helpers.js';

import {
    welcomeCmd,
    goodbyeCmd,
    setWelcomeCmd,
    setGoodbyeCmd,
    setKickCmd,
    testWelcomeCmd,
    testGoodbyeCmd,
    testKickCmd,
    testLlegadaCmd
} from './group.js';
import { deleteCmd } from './delete.js';
import { sayCmd } from './say.js';
import { cacheCmd } from './cache.js';
import { infoCmd, helpCmd } from './general.js';
import { banCmd } from './ban.js';
import { addCmd } from './add.js';
import { muteCmd, unmuteCmd, mutelistCmd } from './mute.js';
import { tiktokCmd } from './tiktok.js';
import { ytmp4Cmd } from './ytmp4.js';
import { ytmp3Cmd } from './ytmp3.js';
import { igCmd } from './ig.js';
import { saCmd } from './sa.js';
import { twitterCmd } from './twitter.js';
import { fbCmd } from './fb.js';
import { neekoCmd } from './neeko.js';
import { randomStickerCmd } from './rs.js';
import { stickerCmd } from './s.js';
import { bcvCmd } from './bcv.js';
import { pfpCmd } from './pfp.js';
import { toImgCmd } from './toimg.js';
import { toVidCmd } from './tovid.js';
import { gelbooruCmd } from './gelbooru.js';
import { wallhavenCmd } from './wallhaven.js';
import { zerochanCmd } from './zerochan.js';
import { secretariaCmd } from './secretaria.js'
import { ytpostCmd } from './ytpost.js'

import { randomCmd } from './random.js';

const listCmds = [
    deleteCmd,
    sayCmd,
    stickerCmd,
    cacheCmd,
    infoCmd,
    helpCmd,
    banCmd,
    addCmd,
    muteCmd,
    unmuteCmd,
    mutelistCmd,
    tiktokCmd,
    ytmp4Cmd,
    ytmp3Cmd,
    igCmd,
    twitterCmd,
    saCmd,
    fbCmd,
    neekoCmd,
    welcomeCmd,
    goodbyeCmd,
    setWelcomeCmd,
    setGoodbyeCmd,
    setKickCmd,
    testWelcomeCmd,
    testGoodbyeCmd,
    testKickCmd,
    testLlegadaCmd,
    randomStickerCmd,
    bcvCmd,
    pfpCmd,
    toImgCmd,
    toVidCmd,
    gelbooruCmd,
    wallhavenCmd,
    zerochanCmd,
    secretariaCmd,
    ytpostCmd
];

const cmdMap = new Map();

for (const cmd of listCmds) {
    for (const trig of cmd.triggers) {
        cmdMap.set(trig.toLowerCase(), cmd);
    }
}

export async function processCmd(ctx) {
    const { sock, msg, chatId, text, timeNow, botState, quotedMsgId } = ctx;
    const isGroup = chatId.endsWith('@g.us');

    const senderId =
        msg.key?.participant ||
        msg.participant ||
        (!isGroup ? chatId : null);

    const senderAlt =
        msg.key?.participantAlt ||
        msg.participantAlt ||
        (!isGroup ? msg.key?.remoteJidAlt : null);

    const cmdText = text.trim().split(/\s+/)[0];
    let cmd = cmdMap.get(cmdText);

    if (!cmd && isGroup && quotedMsgId) {
        const userMemory = botState.aiMemory?.get(`${chatId}:${senderId}`);
        if (userMemory && userMemory.lastBotMsgId === quotedMsgId && timeNow - userMemory.updatedAt <= 15 * 60 * 1000) {
            cmd = neekoCmd;
        }
    }

    if (!cmd && text.startsWith('!')) {
        return;
    }

    const senderIdentities = await obtenerVariantesUsuario(sock, senderId, senderAlt);
    ctx.senderId = senderId;
    ctx.senderAlt = senderAlt;
    ctx.senderIdentities = senderIdentities;

    if (
        isGroup &&
        !msg.key?.fromMe &&
        isUserMuted(chatId, ...senderIdentities.jids, senderId, senderAlt)
    ) {
        return;
    }

    if (!cmd) {
        await randomCmd(ctx);
        return;
    }

    if (cmd.onlyGroup && !isGroup) {
        return;
    }

    if (cmd.onlyPrivate && isGroup) {
        return;
    }

    // 1. Validación de quién envía el comando (Categoría A y Categoría B)
    if (cmd.onlyAuthorized || cmd.onlyBotAdmin) {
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
    }

    // 2. Validación de rol admin real de Neeko en WhatsApp (solo Categoría B)
    if (cmd.onlyBotAdmin && isGroup) {
        const botEsAdmin = await isBotAdmin(sock, chatId);
        if (!botEsAdmin) {
            await safelyResponse(sock, msg, 'Neeko necesita admin :(', true);
            return;
        }
    }

    if (cmd.cooldown && isSpam(ctx, cmd.name, cmd.cooldown)) {
        return;
    }

    await cmd.execute(ctx);
}