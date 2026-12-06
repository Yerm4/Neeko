import { isSpam } from '#core/cooldown.js';
import { isAdmin } from '#core/permisos.js';
import { safelyResponse } from '#core/response.js';
import { isUserMuted } from '#core/mute.js';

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
import { gelbooruCmd } from './gelbooru.js';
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
import { stickerCmd } from './sticker.js';
import { bcvCmd } from './bcv.js';
import { pfpCmd } from './pfp.js';
import { toImgCmd } from './toimg.js'
import { toVidCmd } from './tovid.js'

import { randomCmd } from './random.js';

const listCmds = [
    deleteCmd,
    sayCmd,
    gelbooruCmd,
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
    toVidCmd
];

const cmdMap = new Map();

for (const cmd of listCmds) {
    for (const trig of cmd.triggers) {
        cmdMap.set(trig.toLowerCase(), cmd);
    }
}

export async function processCmd(ctx) {
    const { sock, msg, chatId, text, timeNow, botState, quotedMsgId } = ctx;
    const senderId = msg.key?.participant || msg.participant;
    const senderAlt = msg.key?.participantAlt;

    // Ignorar en completo silencio a usuarios silenciados en este grupo
    if (chatId.endsWith('@g.us') && !msg.key?.fromMe && isUserMuted(chatId, senderId, senderAlt)) {
        return;
    }

    const cmdText = text.trim().split(/\s+/)[0];
    let cmd = cmdMap.get(cmdText);

    if (!cmd && chatId.endsWith('@g.us') && quotedMsgId) {
        const userMemory = botState.aiMemory?.get(`${chatId}:${senderId}`);
        if (userMemory && userMemory.lastBotMsgId === quotedMsgId && timeNow - userMemory.updatedAt <= 15 * 60 * 1000) {
            cmd = neekoCmd;
        }
    }

    if (!cmd && !text.startsWith('!') && await randomCmd(ctx)) {
        return;
    }

    if (!cmd) {
        return;
    }

    if (cmd.onlyGroup && !chatId.endsWith('@g.us')) {
        return;
    }

    if (cmd.onlyAdmin) {
        if (!(await isAdmin(sock, chatId, senderId))) {
            await safelyResponse(sock, msg, 'Neeko no cree que seas admin', true);
            return;
        }
    }

    if (cmd.cooldown && isSpam(ctx, cmd.name, cmd.cooldown)) {
        return;
    }

    await cmd.execute(ctx);
}