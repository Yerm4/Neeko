import pino from 'pino';

// ==========================================
// INTERRUPTOR PRINCIPAL DE DIAGNÓSTICO
// Cambia a `false` cuando termines de depurar
// ==========================================
const FORZAR_DEBUG_DIAGNOSTICO = false;

export const DEBUG_DIAGNOSTICO =
    FORZAR_DEBUG_DIAGNOSTICO || process.env.DEBUG_DIAGNOSTICO === 'true';

const RUIDO_SIGNAL = [
    'Failed to decrypt message with any known session',
    'Bad MAC',
    'MessageCounterError: Key used already or never filled',
    'No matching sessions found for message',
    'No session found to decrypt message',
    'No session record',
    'Session error:',
    'Closing stale open session',
    'Closing open session in favor of incoming prekey bundle',
    'Decrypted message with closed session'
];

export const rawLog = console.log.bind(console);
export const rawInfo = console.info.bind(console);
export const rawWarn = console.warn.bind(console);
export const rawError = console.error.bind(console);

let filtroInstalado = false;

function toErrorText(args) {
    return args
        .map((item) => (item instanceof Error ? `${item.message} ${item.stack || ''}` : String(item)))
        .join(' ');
}

function isSignalSessionDump(args) {
    for (const arg of args) {
        if (typeof arg === 'string') {
            if (arg.includes('Closing session:') || arg.includes('SessionEntry')) return true;
        } else if (arg?.constructor?.name === 'SessionEntry') {
            return true;
        }
    }
    return false;
}

function isSignalNoiseError(args) {
    const text = toErrorText(args);
    return RUIDO_SIGNAL.some((patron) => text.includes(patron));
}

/**
 * Filtra volcados internos de SessionEntry y errores esperados de renegociación Signal
 * cuando DEBUG_DIAGNOSTICO está en false.
 */
export function iniciarDiagnostico() {
    if (filtroInstalado) return;
    filtroInstalado = true;

    console.log = (...args) => {
        if (isSignalSessionDump(args)) return;
        if (!DEBUG_DIAGNOSTICO && isSignalNoiseError(args)) return;
        rawLog(...args);
    };

    console.info = (...args) => {
        if (isSignalSessionDump(args)) return;
        rawInfo(...args);
    };

    console.warn = (...args) => {
        if (isSignalSessionDump(args)) return;
        if (!DEBUG_DIAGNOSTICO && isSignalNoiseError(args)) return;
        rawWarn(...args);
    };

    console.error = (...args) => {
        if (isSignalSessionDump(args)) return;
        if (!DEBUG_DIAGNOSTICO && isSignalNoiseError(args)) return;
        rawError(...args);
    };

    if (DEBUG_DIAGNOSTICO) {
        rawLog('[DIAG] Modo diagnóstico ACTIVO (logs detallados de Signal y Baileys habilitados).');
    }
}

export function createWaLogger() {
    return pino({ level: DEBUG_DIAGNOSTICO ? 'info' : 'silent' });
}

export function diag(...args) {
    if (!DEBUG_DIAGNOSTICO) return;
    rawLog('[DIAG]', ...args);
}

export function diagConexion(sock) {
    if (!DEBUG_DIAGNOSTICO) return;
    rawLog(`[DIAG] JID: ${sock.neekoJid} | LID: ${sock.neekoLid}`);
}

export function diagUpsert(type, messages) {
    if (!DEBUG_DIAGNOSTICO) return;
    rawLog(`[DIAG] messages.upsert | type=${type} | total=${messages?.length ?? 0}`);
}

export function diagMensajeSinCuerpo(chatId, msg) {
    if (!DEBUG_DIAGNOSTICO) return;
    const participant = msg?.key?.participant || msg?.participant || 'N/A';
    const participantAlt = msg?.key?.participantAlt || msg?.participantAlt || 'N/A';
    const remoteJidAlt = msg?.key?.remoteJidAlt || 'N/A';
    rawLog(
        `[DIAG] Mensaje sin cuerpo en ${chatId} | id=${msg?.key?.id ?? 'N/A'} | participant=${participant} | participantAlt=${participantAlt} | remoteJidAlt=${remoteJidAlt} | stubType=${msg?.messageStubType ?? 'N/A'} | params=${JSON.stringify(msg?.messageStubParameters || [])}`
    );
}
