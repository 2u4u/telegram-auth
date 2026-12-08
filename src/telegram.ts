// Login links go through ntfc (mssge.ru → @ntfc_bot), not a per-app bot.
// NTFC_URL is the full keyed URL: https://mssge.ru/api/send-message/<NTFC_KEY>.
// HTTPS only: the message carries the one-time login URL, which is a credential.
// (Plain http:// is also answered with a 301, and fetch turns a redirected POST into a GET.)
export function loginMessageEndpoint(env: Record<string, string | undefined> = process.env): string | null {
  const url = env.NTFC_URL?.trim();
  return url && url.startsWith('https://') ? url : null;
}

export async function sendTelegramMessage(_botToken: string | undefined, _chatId: string, text: string): Promise<boolean> {
  const endpoint = loginMessageEndpoint();
  if (!endpoint) {
    console.error('[telegram-auth] NTFC_URL is not set (or not https://) — cannot send login message');
    return false;
  }
  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: text }),
    });
    if (!resp.ok) {
      // Never log the endpoint: it contains the key.
      console.error('[telegram-auth] login message API error:', resp.status, await resp.text());
      return false;
    }
    return true;
  } catch (err) {
    console.error('[telegram-auth] Failed to send login message:', err instanceof Error ? err.message : err);
    return false;
  }
}

function formatLoginMessage(appName: string, loginUrl: string, ip: string, ua: string, geo: string): string {
  return [
    `🔐 ${appName} login link`,
    '',
    loginUrl,
    '',
    'Valid for 2 hours. One-time use.',
    '',
    `📍 IP: ${ip}${geo ? ` (${geo})` : ''}`,
    `🌐 ${ua}`,
  ].join('\n');
}

/**
 * Sends a chat-bound login link to each chatId. The URL is built per-chat via
 * `buildLoginUrl`, so each recipient's session, when created, carries that
 * specific chatId.
 */
export async function broadcastLoginLink(
  botToken: string | undefined,
  chatIds: string[],
  appName: string,
  buildLoginUrl: (chatId: string) => string,
  ip: string,
  ua: string,
  geo: string,
): Promise<number> {
  let sent = 0;
  for (const chatId of chatIds) {
    const text = formatLoginMessage(appName, buildLoginUrl(chatId), ip, ua, geo);
    if (await sendTelegramMessage(botToken, chatId, text)) sent++;
  }
  return sent;
}
