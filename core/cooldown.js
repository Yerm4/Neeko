export function isSpam(ctx, commandName, cooldown = 5000) {
    const { chatId, timeNow, botState } = ctx;
    const key = `${chatId}:${commandName}`;

    const lastSent = botState.lastMessageByChat.get(key) || 0;
    if (timeNow - lastSent < cooldown) {
        return true;
    }

    botState.lastMessageByChat.set(key, timeNow);
    return false;
}