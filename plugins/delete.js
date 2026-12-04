import { jidNormalizedUser } from "@whiskeysockets/baileys"
import { isNeekoAdmin } from "#core/permisos.js"
import { safelyResponse } from "#core/response.js"
import { getContextInfo } from "#core/helpers.js"

export const deleteCmd = {
    name: "delete",
    triggers: ["!delete", "!del"],
    onlyGroup: true,
    onlyAdmin: true,

    async execute(ctx) {
        const { sock, msg, chatId } = ctx
        const contextInfo = getContextInfo(msg)

        if (!contextInfo?.stanzaId) {
            await safelyResponse(sock, msg, "Necesitas responder a un mensaje para borrarlo.", true)
            return
        }

        if (!(await isNeekoAdmin(sock, chatId))) {
            await safelyResponse(sock, msg, "No soy admin :(", true)
            return
        }

        const participantCitado = contextInfo.participant
            ? jidNormalizedUser(contextInfo.participant)
            : undefined

        const targetKey = {
            remoteJid: chatId,
            id: contextInfo.stanzaId,
            ...(participantCitado ? { participant: participantCitado } : {}),
            fromMe: false
        }

        try {
            await sock.readMessages([msg.key])

            // 1. Borra el mensaje citado
            await sock.sendMessage(chatId, { delete: targetKey })

            // 2. Borra también el mensaje del comando (!delete / !del)
            if (msg?.key) {
                await sock.sendMessage(chatId, { delete: msg.key })
            }
        } catch (error) {
            await safelyResponse(sock, msg, "No pude borrar el mensaje.", true)
            console.error(`Error en delete.js: ${error}`)
        }
    }
}
