const esperar = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function safelyResponse(
    sock,
    msg,
    textRespuesta,
    citarMensaje = true,
    extraPayload = {}
) {
    const chatId = msg.key.remoteJid;

    await sock.readMessages([msg.key]);
    await sock.sendPresenceUpdate('composing', chatId);

    const retraso = Math.floor(Math.random() * 1000) + 1500;
    await esperar(retraso);

    await sock.sendPresenceUpdate('paused', chatId);
    return await sock.sendMessage(
        chatId,
        {
            text: textRespuesta,
            ...extraPayload
        },
        citarMensaje ? { quoted: msg } : {}
    );
}