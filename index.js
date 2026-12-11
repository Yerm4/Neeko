import makeWASocket, {
    DisconnectReason,
    jidNormalizedUser,
    Browsers,
    makeCacheableSignalKeyStore
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import qrcode from 'qrcode-terminal';
import { SETTINGS } from '#config/settings.js';
import {
    getContextInfo,
    extraerContenidoMensaje,
    registrarMapeoLidPn
} from '#core/helpers.js';
import { isAllowedChat } from '#core/permisos.js';
import { resolveWaVersion, notifyVersionRejected } from '#core/waVersion.js';
import { useSQLiteAuthState, closeAuthDb } from '#core/sqliteAuthState.js';
import { processCmd } from '#plugins/index.js';
import { registrarEventosGrupo } from '#core/groupEvents.js';
import { getBotDb, closeBotDb } from '#core/database.js';
import { registrarSoundStickerEntrante } from '#core/soundSticker.js';
import {
    iniciarDiagnostico,
    createWaLogger,
    diag,
    diagConexion,
    diagUpsert,
    diagMensajeSinCuerpo,
    rawWarn,
    rawError
} from '#core/debug.js';
import {
    iniciarVigilanteSecretaria,
    detenerVigilanteSecretaria
} from '#core/secretariaWorker.js';

try {
    process.loadEnvFile?.();
} catch {
    // Ignorar si no existe .env o ya fue cargado por --env-file
}

iniciarDiagnostico();

const USAR_VERSION_CUSTOM = true;

let globalSock = null;
let hasNotifiedStartup = false;
let isShuttingDown = false;
let isConnecting = false;
let isSocketOpen = false;
let reconnectTimer = null;
let watchdogTimer = null;
let dedupCleanupTimer = null;
let lastActivityAt = Date.now();
let reconnectAttempts = 0;
let forceVersionRefresh = false;

let connectedAtSec = 0;
const MAX_AGE_SECONDS = 35;
const STARTUP_GRACE_SEC = 2;
const CLOCK_SKEW_TOLERANCE_SEC = 2;
const BASE_RECONNECT_DELAY_MS = 5000;
const MAX_RECONNECT_DELAY_MS = 60000;

// ==========================================
// DEDUPLICACIÓN ATÓMICA (RAM L1 + SQLITE L2)
// ==========================================
const processedMsgIds = new Set();
const inFlightMsgIds = new Set();
const MAX_PROCESSED_IDS_RAM = 2500;
const PROCESSED_MSG_TTL_SEC = 7 * 24 * 3600;

let stmtInsertProcessedMsg = null;
let stmtCleanupProcessedMsg = null;

function initMessageDedupStore() {
    if (stmtInsertProcessedMsg) return;
    const db = getBotDb();
    db.exec(`
        CREATE TABLE IF NOT EXISTS processed_messages (
            msg_id TEXT PRIMARY KEY,
            chat_id TEXT NOT NULL,
            processed_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_processed_messages_at
            ON processed_messages(processed_at);
    `);

    stmtInsertProcessedMsg = db.prepare(`
        INSERT OR IGNORE INTO processed_messages (msg_id, chat_id, processed_at)
        VALUES (?, ?, ?)
    `);
    stmtCleanupProcessedMsg = db.prepare(`
        DELETE FROM processed_messages WHERE processed_at < ?
    `);

    cleanupOldProcessedMessages();

    const recentRows = db.prepare(`
        SELECT msg_id FROM processed_messages
        ORDER BY processed_at DESC
        LIMIT ?
    `).all(MAX_PROCESSED_IDS_RAM);

    for (let i = recentRows.length - 1; i >= 0; i--) {
        rememberIdInRam(recentRows[i].msg_id);
    }

    if (!dedupCleanupTimer) {
        dedupCleanupTimer = setInterval(cleanupOldProcessedMessages, 6 * 60 * 60 * 1000);
        dedupCleanupTimer.unref?.();
    }
}

function cleanupOldProcessedMessages() {
    try {
        if (!stmtCleanupProcessedMsg) return;
        const cutoff = Math.floor(Date.now() / 1000) - PROCESSED_MSG_TTL_SEC;
        stmtCleanupProcessedMsg.run(cutoff);
    } catch (err) {
        rawError('Error limpiando historial de mensajes procesados:', err);
    }
}

function rememberIdInRam(msgId) {
    processedMsgIds.add(msgId);
    if (processedMsgIds.size > MAX_PROCESSED_IDS_RAM) {
        const oldestId = processedMsgIds.values().next().value;
        processedMsgIds.delete(oldestId);
    }
}

function claimMessageForProcessing(msgId, chatId) {
    if (!msgId) return false;
    if (inFlightMsgIds.has(msgId) || processedMsgIds.has(msgId)) {
        return false;
    }

    try {
        initMessageDedupStore();
        const nowSec = Math.floor(Date.now() / 1000);
        const res = stmtInsertProcessedMsg.run(msgId, chatId || 'unknown', nowSec);
        if (res.changes === 0) {
            rememberIdInRam(msgId);
            return false;
        }
    } catch (err) {
        rawError('Error verificando deduplicación SQLite:', err);
    }

    inFlightMsgIds.add(msgId);
    rememberIdInRam(msgId);
    return true;
}

// ==========================================
// CACHÉ DE MENSAJES SALIENTES (BAILEYS 7.2.0)
// ==========================================
const sentMessageStore = new Map();

function makeSentStoreKey(key) {
    if (!key?.id) return null;
    const jid = key.remoteJid ? jidNormalizedUser(key.remoteJid) : '';
    const side = key.fromMe ? 'me' : 'them';
    return `${jid}:${key.id}:${side}`;
}

function rememberSentMessage(key, message) {
    if (!key?.id || !message) return;
    const storeKey = makeSentStoreKey({ ...key, fromMe: true });
    if (!storeKey) return;

    sentMessageStore.set(storeKey, { at: Date.now(), message });
    if (sentMessageStore.size > 300) {
        const oldest = sentMessageStore.keys().next().value;
        sentMessageStore.delete(oldest);
    }
}

function getCachedMessage(key) {
    if (!key?.id || !key?.fromMe) return undefined;
    const storeKey = makeSentStoreKey(key);
    if (!storeKey) return undefined;

    const entry = sentMessageStore.get(storeKey);
    if (!entry) return undefined;
    if (Date.now() - entry.at > 15 * 60 * 1000) {
        sentMessageStore.delete(storeKey);
        return undefined;
    }
    return entry.message;
}

function createRetryCache(maxEntries = 2000) {
    const store = new Map();
    return {
        get(key) {
            return store.get(key);
        },
        set(key, value) {
            if (store.size >= maxEntries && !store.has(key)) {
                const oldestKey = store.keys().next().value;
                store.delete(oldestKey);
            }
            store.set(key, value);
        },
        del(key) {
            store.delete(key);
        },
        flushAll() {
            store.clear();
        }
    };
}

const msgRetryCounterCache = createRetryCache();

const botState = {
    botName: SETTINGS.botName,
    lastMessageByChat: new Map()
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const toUnixSeconds = (ts) => {
    if (!ts) return 0;
    if (typeof ts === 'number') return ts > 1e12 ? Math.floor(ts / 1000) : ts;
    if (typeof ts === 'string') {
        const n = Number(ts);
        return Number.isNaN(n) ? 0 : (n > 1e12 ? Math.floor(n / 1000) : n);
    }
    if (typeof ts === 'bigint') {
        const n = Number(ts);
        return Number.isSafeInteger(n) ? (n > 1e12 ? Math.floor(n / 1000) : n) : 0;
    }
    if (typeof ts === 'object') {
        if (typeof ts.toNumber === 'function') return ts.toNumber();
        if (typeof ts.low === 'number') return ts.low;
    }
    return 0;
};

const getDisconnectReasonName = (code) => {
    if (!code) return 'DESCONOCIDO';
    const entry = Object.entries(DisconnectReason).find(([, val]) => val === code);
    return entry ? entry[0] : 'CODIGO_NO_MAPEADO';
};

const getReconnectDelayMs = () => {
    const delay = BASE_RECONNECT_DELAY_MS * (2 ** Math.min(reconnectAttempts, 4));
    return Math.min(delay, MAX_RECONNECT_DELAY_MS);
};

function syncBotIdentities(sock) {
    const candidatos = [sock.user?.id, sock.user?.lid, sock.user?.phoneNumber]
        .filter(Boolean)
        .map(jidNormalizedUser);

    const pn = candidatos.find((j) => j.endsWith('@s.whatsapp.net')) || null;
    const lid = candidatos.find((j) => j.endsWith('@lid')) || null;

    if (pn && lid) {
        registrarMapeoLidPn(lid, pn);
    }

    sock.neekoJid = pn || candidatos[0] || null;
    sock.neekoLid = lid || null;
    sock.neekoIds = new Set(candidatos);
}

function startZombieWatchdog(sock) {
    if (watchdogTimer) clearInterval(watchdogTimer);
    lastActivityAt = Date.now();

    watchdogTimer = setInterval(() => {
        if (isShuttingDown || globalSock !== sock || !isSocketOpen) return;
        const silentMs = Date.now() - lastActivityAt;
        if (silentMs > 150_000) {
            rawWarn(`[Watchdog] Sin actividad por ${Math.round(silentMs / 1000)}s. Reiniciando socket...`);
            try {
                sock.end(new Error('Zombie connection detected'));
            } catch {
                // Ignorar
            }
        }
    }, 30_000);
    watchdogTimer.unref?.();
}

async function startNeeko() {
    if (isShuttingDown || isConnecting) return;
    isConnecting = true;
    isSocketOpen = false;

    try {
        initMessageDedupStore();

        let versionInfo = { version: null, source: 'baileys-default', isLatest: true };

        if (USAR_VERSION_CUSTOM) {
            versionInfo = await resolveWaVersion({
                forceRefresh: forceVersionRefresh
            });
            forceVersionRefresh = false;
        }

        const { version, source, isLatest } = versionInfo;

        console.log(
            `Usando versión WA: ${version ? version.join('.') : 'default'} (${source}) | ¿Es la última?: ${isLatest}`
        );

        const logger = createWaLogger();
        const { state, saveCreds } = await useSQLiteAuthState(
            `${SETTINGS.carpetaSesion}.db`,
            SETTINGS.carpetaSesion
        );

        const sock = makeWASocket({
            ...(version ? { version } : {}),
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, logger),
            },
            browser: Browsers.ubuntu('Chrome'),
            logger,
            msgRetryCounterCache,
            recentMessageCache: { maxMessages: 512, ttlMs: 300_000 },
            syncFullHistory: false,
            shouldSyncHistoryMessage: () => false,
            markOnlineOnConnect: false,
            generateHighQualityLinkPreview: false,
            connectTimeoutMs: 60_000,
            defaultQueryTimeoutMs: 60_000,
            keepAliveIntervalMs: 25_000,
            retryRequestDelayMs: 250,
            getMessage: async (key) => getCachedMessage(key)
        });

        const origSendMessage = sock.sendMessage.bind(sock);
        sock.sendMessage = async (jid, content, options) => {
            const sent = await origSendMessage(jid, content, options);
            if (sent?.key && sent?.message) {
                rememberSentMessage(sent.key, sent.message);
            }
            return sent;
        };

        const origRelayMessage = sock.relayMessage.bind(sock);
        sock.relayMessage = async (jid, message, options) => {
            if (options?.messageId && message) {
                rememberSentMessage({ remoteJid: jid, id: options.messageId, fromMe: true }, message);
            }
            return await origRelayMessage(jid, message, options);
        };

        globalSock = sock;

        sock.ev.on('creds.update', () => {
            saveCreds();
            if (sock.user) {
                syncBotIdentities(sock);
            }
        });

        sock.ev.on('lid-mapping.update', (mapping) => {
            const items = Array.isArray(mapping) ? mapping : [mapping];
            for (const entry of items) {
                if (entry?.lid && entry?.pn) {
                    registrarMapeoLidPn(entry.lid, entry.pn);
                }
            }
        });

        registrarEventosGrupo(sock, {
            isActiveSocket: () => globalSock === sock && !isShuttingDown
        });

        sock.ws?.on?.('frame', () => {
            lastActivityAt = Date.now();
        });

        sock.ev.on('connection.update', async (update) => {
            if (globalSock !== sock) return;
            lastActivityAt = Date.now();

            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                isConnecting = false;
                isSocketOpen = false;
                console.log(`Escanea este código QR para conectar a ${SETTINGS.botName}:`);
                qrcode.generate(qr, { small: true });
            }

            if (connection === 'close') {
                isConnecting = false;
                isSocketOpen = false;
                connectedAtSec = 0;
                detenerVigilanteSecretaria();
                if (watchdogTimer) {
                    clearInterval(watchdogTimer);
                    watchdogTimer = null;
                }

                const boomError = lastDisconnect?.error instanceof Boom
                    ? lastDisconnect.error
                    : new Boom(lastDisconnect?.error);
                const disconnectReason = boomError?.output?.statusCode;
                const reasonName = getDisconnectReasonName(disconnectReason);
                const errorMessage = lastDisconnect?.error?.message || boomError?.message || 'Sin mensaje de error';

                const isTerminalLogout = disconnectReason === DisconnectReason.loggedOut;
                const isSessionReplaced = disconnectReason === DisconnectReason.connectionReplaced;
                const shouldReconnect = !isTerminalLogout && !isSessionReplaced;

                if (disconnectReason === 405) {
                    forceVersionRefresh = notifyVersionRejected(version);
                    rawError(
                        `WhatsApp rechazó la versión (${version ? version.join('.') : 'default'}) con 405. Se buscará una revisión actualizada.`
                    );
                }

                if (isSessionReplaced) {
                    rawWarn(
                        'Conexión reemplazada por otra instancia (440 connectionReplaced). Se detiene la reconexión automática para evitar bucles.'
                    );
                }

                const delayMs = shouldReconnect ? getReconnectDelayMs() : 0;
                reconnectAttempts += 1;

                rawError(
                    `Conexión cerrada | Código: ${disconnectReason ?? 'N/A'} (${reasonName}) | Motivo: ${errorMessage} | ¿Reconectando?: ${shouldReconnect}${shouldReconnect ? ` en ${delayMs / 1000}s` : ''}`
                );

                if (shouldReconnect && !isShuttingDown && !reconnectTimer) {
                    reconnectTimer = setTimeout(() => {
                        reconnectTimer = null;
                        if (!isShuttingDown) {
                            startNeeko();
                        }
                    }, delayMs);
                }
            } else if (connection === 'open') {
                isConnecting = false;
                isSocketOpen = true;
                reconnectAttempts = 0;
                connectedAtSec = Math.floor(Date.now() / 1000);
                startZombieWatchdog(sock);
                iniciarVigilanteSecretaria(sock, {
                    isActiveSocket: () => globalSock === sock && isSocketOpen && !isShuttingDown
                });

                syncBotIdentities(sock);
                console.log(`¡${SETTINGS.botName} conectado exitosamente a WhatsApp!`);
                diagConexion(sock);

                if (!hasNotifiedStartup && sock.user?.id) {
                    hasNotifiedStartup = true;
                    setTimeout(async () => {
                        for (const admin of SETTINGS.adminJids) {
                            if (!isSocketOpen || isShuttingDown || globalSock !== sock) break;
                            try {
                                await sock.sendMessage(admin, {
                                    text: `*${SETTINGS.botName} encendida*`
                                });
                                await sleep(1000);
                            } catch (err) {
                                console.log(`No se pudo notificar a ${admin}:`, err.message);
                            }
                        }
                    }, 5000);
                }
            }
        });

        sock.ev.on('messages.upsert', ({ messages, type }) => {
            if (globalSock !== sock) return;
            lastActivityAt = Date.now();
            diagUpsert(type, messages);

            if (type !== 'notify' || !Array.isArray(messages)) return;

            for (const msg of messages) {
                const msgId = msg?.key?.id;
                try {
                    if (!msg || !msgId) continue;

                    const chatId = msg.key?.remoteJid;
                    if (!chatId || chatId === 'status@broadcast') continue;

                    // Cachear pares LID <-> PN de mensajes entrantes incluso si llegan como stub
                    if (msg.key?.participant && msg.key?.participantAlt) {
                        registrarMapeoLidPn(msg.key.participant, msg.key.participantAlt);
                    }
                    if (msg.key?.remoteJid && msg.key?.remoteJidAlt) {
                        registrarMapeoLidPn(msg.key.remoteJid, msg.key.remoteJidAlt);
                    }

                    if (msg.messageStubType || !msg.message) {
                        diagMensajeSinCuerpo(chatId, msg);
                        continue;
                    }

                    const msgTimestamp = toUnixSeconds(msg.messageTimestamp);
                    const nowSec = Math.floor(Date.now() / 1000);

                    if (!msgTimestamp || nowSec - msgTimestamp > MAX_AGE_SECONDS) {
                        diag(`Descartado por antigüedad (${nowSec - msgTimestamp}s) en ${chatId}`);
                        continue;
                    }

                    if (connectedAtSec && nowSec - connectedAtSec < STARTUP_GRACE_SEC) {
                        continue;
                    }

                    if (connectedAtSec && msgTimestamp < connectedAtSec - CLOCK_SKEW_TOLERANCE_SEC) {
                        diag(`Descartado pre-reconexión (${connectedAtSec - msgTimestamp}s antes) en ${chatId}`);
                        continue;
                    }

                    if (msg.key?.fromMe && nowSec - msgTimestamp > 15) {
                        continue;
                    }

                    const unwrapped =
                        msg.message.ephemeralMessage?.message ||
                        msg.message.viewOnceMessage?.message ||
                        msg.message.viewOnceMessageV2?.message ||
                        msg.message.viewOnceMessageV2Extension?.message ||
                        msg.message;

                    if (
                        unwrapped.protocolMessage ||
                        unwrapped.reactionMessage ||
                        unwrapped.pollUpdateMessage ||
                        unwrapped.keepInChatMessage
                    ) {
                        continue;
                    }

                    if (!isAllowedChat(msg, chatId)) {
                        console.log(`No respondi en ${chatId} (participant: ${msg.key?.participant || 'N/A'})`);
                        continue;
                    }

                    const contenido = extraerContenidoMensaje(unwrapped);
                    const stickerEntrante =
                        contenido.lottieStickerMessage?.message?.stickerMessage ||
                        contenido.stickerMessage;

                    if (stickerEntrante?.audioMessage) {
                        registrarSoundStickerEntrante(msgId, stickerEntrante);
                    }

                    const rawText = (
                        contenido.conversation ||
                        contenido.extendedTextMessage?.text ||
                        contenido.imageMessage?.caption ||
                        contenido.videoMessage?.caption ||
                        ''
                    ).trim();
                    const text = rawText.toLowerCase();
                    const contextInfo = getContextInfo(msg);
                    const quotedMsgId = contextInfo?.stanzaId;

                    if (!text) continue;

                    if (msg.key?.fromMe && !/^[!/.]/.test(rawText)) {
                        continue;
                    }

                    if (!claimMessageForProcessing(msgId, chatId)) continue;

                    const timeNow = Date.now();
                    const senderLog = msg.key?.participant || chatId;
                    diag(`Entrante OK | chat=${chatId} | sender=${senderLog} | alt=${msg.key?.participantAlt || msg.key?.remoteJidAlt || 'N/A'} | id=${msgId}`);
                    console.log(`Mensaje en ${chatId}: ${rawText}`);

                    processCmd({
                        sock,
                        msg,
                        chatId,
                        text,
                        rawText,
                        timeNow,
                        botState,
                        quotedMsgId
                    })
                        .catch((error) => {
                            rawError('Error procesando mensaje entrante:', error);
                        })
                        .finally(() => {
                            inFlightMsgIds.delete(msgId);
                        });
                } catch (error) {
                    if (msgId) inFlightMsgIds.delete(msgId);
                    rawError('Error filtrando mensaje entrante:', error);
                }
            }
        });
    } catch (error) {
        isConnecting = false;
        isSocketOpen = false;
        rawError('Error al iniciar socket de Neeko:', error);

        if (!isShuttingDown && !reconnectTimer) {
            const delayMs = getReconnectDelayMs();
            reconnectAttempts += 1;
            reconnectTimer = setTimeout(() => {
                reconnectTimer = null;
                if (!isShuttingDown) {
                    startNeeko();
                }
            }, delayMs);
        }
    }
}

async function shutdownNeeko() {
    if (isShuttingDown) {
        closeAuthDb();
        closeBotDb();
        process.exit(0);
    }

    isShuttingDown = true;
    const forceExit = setTimeout(() => {
        closeAuthDb();
        closeBotDb();
        process.exit(0);
    }, 2500);

    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    if (watchdogTimer) {
        clearInterval(watchdogTimer);
        watchdogTimer = null;
        detenerVigilanteSecretaria();
    }
    if (dedupCleanupTimer) {
        clearInterval(dedupCleanupTimer);
        dedupCleanupTimer = null;
    }

    console.log(`\nApagando a ${SETTINGS.botName}...`);
    if (isSocketOpen && globalSock?.user?.id) {
        try {
            for (const admin of SETTINGS.adminJids) {
                await globalSock.sendMessage(admin, {
                    text: `*${SETTINGS.botName} apagada*`
                });
                await sleep(400);
            }
        } catch (error) {
            console.log('No se pudo enviar el aviso de apagado:', error.message);
        }
    }

    if (globalSock) {
        try {
            globalSock.end(undefined);
            if (isSocketOpen) {
                await sleep(150);
            }
        } catch {
            // Ignorar
        }
    }
    isSocketOpen = false;
    closeAuthDb();
    closeBotDb();
    clearTimeout(forceExit);
    process.exit(0);
}

process.on('SIGINT', shutdownNeeko);
process.on('SIGTERM', shutdownNeeko);

process.on('uncaughtException', (err) => {
    rawError('Excepción no capturada:', err);
});

process.on('unhandledRejection', (reason) => {
    rawError('Promesa rechazada sin manejar:', reason);
});

startNeeko();