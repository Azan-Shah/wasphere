import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';

// Keep the Inbox path on the same response budget as messages sent via WA proxy.
export async function sendThroughWaServer(
  endpoint: string,
  token: string,
  body: unknown,
  badRequestMessage: string,
): Promise<{ messageId?: string }> {
  const configured = Number(process.env.WA_PROXY_RESPONSE_TIMEOUT_MS || 60_000);
  const timeout = Number.isSafeInteger(configured) && configured > 0 && configured <= 2_147_483_647
    ? configured : 60_000;
  const signal = AbortSignal.timeout(timeout);
  let response: Response;
  let data: { message?: string; error?: string; messageId?: string; deliveryUncertain?: boolean } | null;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'X-Api-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    try {
      data = await response.json() as typeof data;
    } catch (error) {
      if (signal.aborted) throw error;
      data = null;
    }
  } catch {
    throw new ServiceUnavailableException({
      error: signal.aborted ? 'WA_REQUEST_TIMEOUT' : 'WA_SERVER_UNREACHABLE',
      message: 'Could not confirm delivery from WA Server. Check the message status before retrying.',
      deliveryUncertain: true,
    });
  }

  if (response.ok) return { messageId: data?.messageId };
  const reason = data?.message || data?.error;
  if ((response.status >= 400 && response.status < 500) || response.status === 501) {
    throw new BadRequestException(reason || badRequestMessage);
  }
  throw new ServiceUnavailableException({
    error: data?.error ?? 'WA_SERVER_ERROR',
    message: reason || 'WA Server could not complete the send.',
    ...(data?.deliveryUncertain ? { deliveryUncertain: true } : {}),
  });
}
