import makeWASocket, {
    DisconnectReason,
    jidNormalizedUser,
    Browsers,
    makeCacheableSignalKeyStore
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { inspect } from 'node:util';
import { SETTINGS } from '#config/settings.js';
import { getContextInfo, extraerContenidoMensaje } from '#core/helpers.js';
import { isAllowedChat } from '#core/permisos.js';
import { resolveWaVersion, notifyVersionRejected } from '#core/waVersion.js';
import { useSQLiteAuthState, closeAuthDb } from '#core/sqliteAuthState.js';
import { processCmd } from '#plugins/index.js';
import { registrarEventosGrupo } from '#core/groupEvents.js';
import { closeBotDb } from '#core/database.js';

try {
    process.loadEnvFile?.();
} catch {
    // Ignorar si no existe .env o ya fue cargado por --env-file
}

// ==========================================
// INTERRUPTORES DE DIAGNÓSTICO Y PROTOCOLO
// ==========================================
const DEBUG_DIAGNOSTICO = false;
const USAR_VERSION_CUSTOM = true;

let globalSock = null;
let hasNotifiedStartup = false;
let isShuttingDown = false;
let isConnecting = false;
let isSocketOpen = false;
let reconnectTimer = null;
let watchdogTimer = null;
let lastActivityAt = Date.now();
let reconnectAttempts = 0;
let forceVersionRefresh = false;

let connectedAtSec = 0;
const MAX_AGE_SECONDS = 120;
const STARTUP_GRACE_SEC = 2;
const BASE_RECONNECT_DELAY_MS = 5000;
const MAX_RECONNECT_DELAY_MS = 60000;

const processedMsgIds = new Set();
const MAX_PROCESSED_IDS = 1000;

// Caché acotada de mensajes enviados para responder a retry receipts (PR #2763 / digao#2)
const sentMessageStore = new Map();
function rememberSentMessage(key, message) {
    if (!key?.id || !message) return;
    sentMessageStore.set(key.id, { at: Date.now(), message });
    if (sentMessageStore.size > 200) {
        const oldest = sentMessageStore.keys().next().value;
        sentMessageStore.delete(oldest);
    }
}
function getCachedMessage(key) {
    if (!key?.id) return undefined;
    const entry = sentMessageStore.get(key.id);
    if (!entry) return undefined;
    if (Date.now() - entry.at > 15 * 60 * 1000) {
        sentMessageStore.delete(key.id);
        return undefined;
    }
    return entry.message;
}

// Caché de reintentos para que Baileys renegocie sesiones Bad MAC sin bucles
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

const RUIDO_SIGNAL = [
    'Failed to decrypt message with any known session',
    'Bad MAC',
    'MessageCounterError: Key used already or never filled',
    'No matching sessions found for message',
    'No session found to decrypt message',
    'No session record',
    'Session error:'
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const markMessageProcessed = (msgId) => {
    if (!msgId) return false;
    if (processedMsgIds.has(msgId)) return true;

    processedMsgIds.add(msgId);
    if (processedMsgIds.size > MAX_PROCESSED_IDS) {
        const oldestId = processedMsgIds.values().next().value;
        processedMsgIds.delete(oldestId);
    }
    return false;
};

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

const toErrorText = (args) =>
    args
        .map((item) => (item instanceof Error ? `${item.message} ${item.stack || ''}` : String(item)))
        .join(' ');

const isSignalSessionDump = (args) => {
    for (const arg of args) {
        if (typeof arg === 'string') {
            if (arg.includes('Closing session:') || arg.includes('SessionEntry')) return true;
        } else if (arg?.constructor?.name === 'SessionEntry') {
            return true;
        }
    }
    return false;
};

const isSignalNoiseError = (args) => {
    const text = toErrorText(args);
    return RUIDO_SIGNAL.some((patron) => text.includes(patron));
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

const logOriginal = console.log.bind(console);
const infoOriginal = console.info.bind(console);
const warnOriginal = console.warn.bind(console);
const errorOriginal = console.error.bind(console);

console.log = (...args) => {
    if (isSignalSessionDump(args)) return;
    if (!DEBUG_DIAGNOSTICO && isSignalNoiseError(args)) return;
    logOriginal(...args);
};

console.info = (...args) => {
    if (isSignalSessionDump(args)) return;
    infoOriginal(...args);
};

console.warn = (...args) => {
    if (isSignalSessionDump(args)) return;
    if (!DEBUG_DIAGNOSTICO && isSignalNoiseError(args)) return;
    warnOriginal(...args);
};

console.error = (...args) => {
    if (isSignalSessionDump(args)) return;
    if (!DEBUG_DIAGNOSTICO && isSignalNoiseError(args)) return;
    errorOriginal(...args);
};

function startZombieWatchdog(sock) {
    if (watchdogTimer) clearInterval(watchdogTimer);
    lastActivityAt = Date.now();

    watchdogTimer = setInterval(() => {
        if (isShuttingDown || globalSock !== sock || !isSocketOpen) return;
        const silentMs = Date.now() - lastActivityAt;
        // Issue #2302: Si no hay actividad WS en 2.5 minutos, forzar cierre limpio del socket zombi
        if (silentMs > 150_000) {
            warnOriginal(`[Watchdog] Sin actividad por ${Math.round(silentMs / 1000)}s. Reiniciando socket...`);
            try {
                sock.end(new Error('Zombie connection detected'));
            } catch {
                // Ignorar
            }
        }
    }, 30_000);
}

async function startNeeko() {
    if (isShuttingDown || isConnecting) return;
    isConnecting = true;
    isSocketOpen = false;

    try {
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

        const logger = pino({ level: DEBUG_DIAGNOSTICO ? 'warn' : 'silent' });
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

        // Envolver sendMessage para guardar en caché los mensajes salientes
        const origSendMessage = sock.sendMessage.bind(sock);
        sock.sendMessage = async (jid, content, options) => {
            const sent = await origSendMessage(jid, content, options);
            if (sent?.key && sent?.message) {
                rememberSentMessage(sent.key, sent.message);
            }
            return sent;
        };

        globalSock = sock;
        sock.ev.on('creds.update', saveCreds);
        
        registrarEventosGrupo(sock, {
            isActiveSocket: () => globalSock === sock && !isShuttingDown
        });

        // Registrar actividad en el WebSocket subyacente para el watchdog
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
                const shouldReconnect = disconnectReason !== DisconnectReason.loggedOut;

                if (disconnectReason === 405) {
                    forceVersionRefresh = notifyVersionRejected(version);
                    errorOriginal(
                        `WhatsApp rechazó la versión (${version ? version.join('.') : 'default'}) con 405. Se buscará una revisión actualizada.`
                    );
                }

                const delayMs = shouldReconnect ? getReconnectDelayMs() : 0;
                reconnectAttempts += 1;

                errorOriginal(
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

                console.log(`¡${SETTINGS.botName} conectado exitosamente a WhatsApp!`);
                sock.neekoJid = jidNormalizedUser(sock.user?.id);
                sock.neekoLid = jidNormalizedUser(sock.user?.lid);

                if (DEBUG_DIAGNOSTICO) {
                    console.log(`[DIAG] JID: ${sock.neekoJid} | LID: ${sock.neekoLid}`);
                }

                // Esperar 5s tras abrir para no competir con offline_preview / USync (Issue #2340)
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

        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (globalSock !== sock) return;
            lastActivityAt = Date.now();

            if (DEBUG_DIAGNOSTICO) {
                console.log(`[DIAG] messages.upsert | type=${type} | total=${messages?.length ?? 0}`);
            }

            if (type !== 'notify' || !Array.isArray(messages)) return;

            for (const msg of messages) {
                try {
                    if (!msg) continue;

                    const chatId = msg.key?.remoteJid;
                    if (!chatId || chatId === 'status@broadcast') continue;

                    if (!msg.message) {
                        if (DEBUG_DIAGNOSTICO) {
                            console.log(
                                `[DIAG] Mensaje sin cuerpo en ${chatId} | stubType=${msg.messageStubType ?? 'N/A'} | params=${JSON.stringify(msg.messageStubParameters || [])}`
                            );
                        }
                        continue;
                    }

                    const msgTimestamp = toUnixSeconds(msg.messageTimestamp);
                    const nowSec = Math.floor(Date.now() / 1000);

                    if (!msgTimestamp || nowSec - msgTimestamp > MAX_AGE_SECONDS) {
                        if (DEBUG_DIAGNOSTICO) {
                            console.log(`[DIAG] Descartado por antigüedad (${nowSec - msgTimestamp}s) en ${chatId}`);
                        }
                        continue;
                    }
                    if (connectedAtSec && nowSec - connectedAtSec < STARTUP_GRACE_SEC) {
                        continue;
                    }
                    if (connectedAtSec && msgTimestamp < connectedAtSec - 5) {
                        continue;
                    }
                    if (msg.key?.fromMe && nowSec - msgTimestamp > 20) {
                        continue;
                    }

                    if (!isAllowedChat(msg, chatId)) {
                        console.log(`No respondi en ${chatId} (participant: ${msg.key?.participant || 'N/A'})`);
                        continue;
                    }

                    const contenido = extraerContenidoMensaje(msg.message);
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
                    if (markMessageProcessed(msg.key?.id)) continue;

                    const timeNow = Date.now();
                    console.log(`Mensaje en ${chatId}: ${rawText}`);

                    await processCmd({
                        sock,
                        msg,
                        chatId,
                        text,
                        rawText,
                        timeNow,
                        botState,
                        quotedMsgId
                    });
                } catch (error) {
                    errorOriginal('Error procesando mensaje entrante:', error);
                }
            }
        });
    } catch (error) {
        isConnecting = false;
        isSocketOpen = false;
        errorOriginal('Error al iniciar socket de Neeko:', error);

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
        process.exit(0);
    }

    isShuttingDown = true;
    const forceExit = setTimeout(() => {
        closeAuthDb();
        process.exit(0);
    }, 2000);

    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    if (watchdogTimer) {
        clearInterval(watchdogTimer);
        watchdogTimer = null;
    }

    console.log(`\nApagando a ${SETTINGS.botName}...`);
    if (isSocketOpen && globalSock?.user?.id) {
        try {
            for (const admin of SETTINGS.adminJids) {
                await globalSock.sendMessage(admin, {
                    text: `*${SETTINGS.botName} apagada*`
                });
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
    clearTimeout(forceExit);
    process.exit(0);
}

process.on('SIGINT', shutdownNeeko);
process.on('SIGTERM', shutdownNeeko);

process.on('uncaughtException', (err) => {
    errorOriginal('Excepción no capturada:', err);
});

process.on('unhandledRejection', (reason) => {
    errorOriginal('Promesa rechazada sin manejar:', reason);
});

startNeeko();
