import * as https from 'https';
import * as net from 'net';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { BadRequestException, ConflictException, HttpException, HttpStatus, Injectable, NotFoundException, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import makeWASocket, {
  Browsers,
  DEFAULT_CONNECTION_CONFIG,
  DisconnectReason,
  S_WHATSAPP_NET,
  useMultiFileAuthState,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  WASocket,
  WAMessage,
  WAMessageKey,
  getInteractiveResponse,
  BaileysEventMap,
  proto,
  getContentType,
  decryptPollVote,
  getAggregateVotesInPollMessage,
  getKeyAuthor,
  jidNormalizedUser,
  downloadMediaMessage,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import * as fs from 'fs';
import * as path from 'path';
import * as QRCode from 'qrcode';
import { WebhookService } from '../webhooks/webhook.service';
import { sanitizeMessage, sanitizeMessageUpdate, sanitizeReceipt } from '../webhooks/sanitize-message';
import { safeFetch } from '../common/safe-fetch';
import {
  IWhatsAppAdapter,
  SessionInfo,
  SendResult,
  GroupInfo,
  ContactCheckResult,
  ProfileInfo,
  GroupSetting,
  PresenceType,
} from './whatsapp-adapter.interface';
import { SessionConfig, SESSION_CONFIG_DEFAULTS } from './session-config.interface';
import { messageCacheKey, sameChat, senderAddress } from './message-address';
import { reserveSendSlot } from './send-pacing';

export type { proto } from '@whiskeysockets/baileys';

// Allowlist for Baileys disconnect reason strings surfaced in API responses / webhooks.
// Prevents raw Boom payload text (which may contain internal state) reaching clients.
const SAFE_DISCONNECT_REASONS: Record<string, string> = {
  '401': 'Unauthorized',
  '405': 'Method Not Allowed',
  '408': 'Connection Timeout',
  '410': 'Gone',
  '428': 'Precondition Required',
  '440': 'Connection Replaced',
  '500': 'Internal Server Error',
  '503': 'Service Unavailable',
  'loggedOut': 'Logged out',
  'badSession': 'Bad session',
  'Unauthorized': 'Unauthorized',
  'unknown': 'Unknown',
};

function sanitiseReason(raw: string): string {
  return SAFE_DISCONNECT_REASONS[raw] ?? 'Disconnected';
}

const PAIRING_REJECTED =
  'WhatsApp rejected the client (405). Check the WA Server version before trying to relink.';
const SOCKET_UNRESPONSIVE = 'WhatsApp socket stopped responding.';
const SOCKET_PROBE_TIMEOUT_MS = 8_000;
const SOCKET_PROBE_INTERVAL_MS = 20_000;

async function resolveMediaBuffer(url: string, maxBytes: number): Promise<Buffer> {
  if (url.startsWith('data:')) {
    const commaIdx = url.indexOf(',');
    if (commaIdx === -1 || !url.slice(0, commaIdx).endsWith(';base64')) {
      throw new Error('Invalid data URI: must be base64-encoded');
    }
    const buf = Buffer.from(url.slice(commaIdx + 1), 'base64');
    if (buf.length > maxBytes) {
      throw new Error(`Data URI exceeds maximum size of ${Math.round(maxBytes / (1024 * 1024))} MiB`);
    }
    return buf;
  }
  return safeFetch(url, { maxBytes }).then((r) => r.buffer());
}

@Injectable()
export class BaileysAdapter implements IWhatsAppAdapter, OnModuleInit {
  private sessions = new Map<string, WASocket>();
  private sessionInfo = new Map<string, SessionInfo>();
  private readonly sessionConfigs = new Map<string, SessionConfig>();
  // Per-session outgoing-send timestamps (ms) for the per-minute rate cap.
  private readonly sendWindow = new Map<string, number[]>();
  private readonly sessionsDir = './sessions';
  private versionLookup?: Promise<[number, number, number]>;
  private versionLookupExpiresAt = 0;
  private readonly socketAttempts = new Map<string, symbol>();
  private readonly reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly socketProbeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly socketProbes = new WeakMap<WASocket, Promise<boolean>>();
  private readonly deleting = new Set<string>();
  private readonly RETRY_DELAY_MS = 5000;

  // Per session: Map<messageId, proto.IWebMessageInfo>
  // Eviction: when size reaches 100, delete the oldest inserted key before inserting the new one.
  private readonly messageCache = new Map<string, Map<string, WAMessage>>();
  private readonly emittedPollVotes = new Map<string, Set<string>>();
  private readonly MESSAGE_CACHE_LIMIT = 100;
  private readonly qrMeta = new Map<string, { generatedAt: Date }>();
  // Profile-picture URL cache keyed by `${sessionId}:${jid}`. WhatsApp pic URLs
  // are temporary, so entries are refreshed after AVATAR_TTL_MS. A null url is
  // cached too (contact has no pic / pic is private) to avoid re-fetching.
  private readonly avatarCache = new Map<string, { url: string | null; at: number }>();
  private readonly avatarRequests = new Map<string, Promise<string | null>>();
  private readonly AVATAR_CACHE_LIMIT = 2_000;
  private readonly AVATAR_TTL_MS = 6 * 60 * 60 * 1000; // 6h

  constructor(private webhookService: WebhookService) {
    // Ensure sessions directory exists
    if (!fs.existsSync(this.sessionsDir)) {
      fs.mkdirSync(this.sessionsDir, { recursive: true });
    }
  }

  async onModuleInit(): Promise<void> {
    await this.restoreAllSessions();
  }

  // ─── Private helpers ────────────────────────────────────────────────────

  private resolveSessionPath(sessionId: string): string {
    const resolvedDir = path.resolve(this.sessionsDir);
    const candidate = path.resolve(this.sessionsDir, sessionId);
    if (!candidate.startsWith(resolvedDir + path.sep)) {
      throw new BadRequestException({ error: 'INVALID_SESSION_ID' });
    }
    return candidate;
  }

  private audioMimetype(url: string, isVoiceNote: boolean): string {
    if (isVoiceNote) return 'audio/ogg; codecs=opus';
    if (url.startsWith('data:')) {
      const mime = url.slice(5, url.indexOf(';'));
      return mime || 'audio/mpeg';
    }
    const ext = url.split('?')[0].split('.').pop()?.toLowerCase() ?? '';
    const map: Record<string, string> = {
      mp3: 'audio/mpeg',
      mp4: 'audio/mp4',
      m4a: 'audio/mp4',
      aac: 'audio/aac',
      wav: 'audio/wav',
      flac: 'audio/flac',
      ogg: 'audio/ogg',
      opus: 'audio/ogg; codecs=opus',
    };
    return map[ext] ?? 'audio/mpeg';
  }

  private toJid(number: string): string {
    if (number.includes('@')) return number;
    const clean = number.replace(/[^0-9]/g, '');
    return `${clean}@s.whatsapp.net`;
  }

  private toGroupJid(id: string): string {
    if (id.includes('@g.us')) return id;
    return `${id}@g.us`;
  }

  private cacheMessage(sessionId: string, msg: WAMessage) {
    if (!msg.key?.id || !msg.message) return;
    const cache = this.messageCache.get(sessionId) ?? new Map<string, WAMessage>();
    const key = messageCacheKey(msg.key);
    cache.delete(key);
    if (cache.size >= this.MESSAGE_CACHE_LIMIT) {
      cache.delete(cache.keys().next().value!);
    }
    cache.set(key, msg);
    this.messageCache.set(sessionId, cache);
  }

  private cachedMessage(sessionId: string, key: WAMessageKey, matchDirection = true) {
    if (!key.id || (matchDirection && typeof key.fromMe !== 'boolean')) return undefined;
    return Array.from(this.messageCache.get(sessionId)?.values() ?? []).reverse().find((message) =>
      message.key.id === key.id && sameChat(message.key, key) &&
      (!matchDirection || Boolean(message.key.fromMe) === key.fromMe));
  }

  private retireSocket(sessionId: string, sock: WASocket, error: Boom) {
    // Baileys 7 closes asynchronously. Publish the failure before returning a
    // send error, and let the socket identity guard ignore a later close event.
    void this.handleConnectionUpdate(sessionId, sock, {
      connection: 'close',
      lastDisconnect: { error, date: new Date() },
    }).catch((err) => console.warn(`[${sessionId}] Reconnect notification failed: ${String(err)}`));
    void Promise.resolve(sock.end(error)).catch((err) => {
      console.warn(`[${sessionId}] Socket cleanup failed: ${String(err)}`);
    });
  }

  private sessionUnavailable(sessionId: string, deliveryUncertain = false): ServiceUnavailableException {
    const info = this.getSessionInfo(sessionId);
    const reason = info.lastError ? `. ${info.lastError}` : '';
    const message = info.status === 'connected'
      ? `Session ${sessionId} socket changed during the request. Check the message status before retrying.`
      : `Session ${sessionId} not connected (status: ${info.status})${reason}`;
    return new ServiceUnavailableException({
      error: 'SESSION_NOT_CONNECTED',
      ...(deliveryUncertain ? { deliveryUncertain: true } : {}),
      message,
      sessionId,
      status: info.status,
      lastError: info.lastError ?? null,
      lastDisconnectCode: info.lastDisconnectCode ?? null,
      retryCount: info.retryCount,
    });
  }

  private getSocket(sessionId: string): WASocket {
    const info = this.sessionInfo.get(sessionId);
    if (!info) throw new NotFoundException(`Session ${sessionId} not found`);
    const sock = this.sessions.get(sessionId);
    if (info.status === 'connected' && sock) {
      if (sock.ws.isOpen) return sock;
      this.retireSocket(sessionId, sock, new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed }));
    }
    throw this.sessionUnavailable(sessionId);
  }

  private async runSocketOperation<T>(sessionId: string, operation: (sock: WASocket) => Promise<T>): Promise<T> {
    const sock = this.getSocket(sessionId);
    try {
      return await operation(sock);
    } catch (error) {
      if (this.sessions.get(sessionId) === sock && sock.ws.isOpen) {
        const code = (error as Boom)?.output?.statusCode;
        if (code === DisconnectReason.connectionClosed) {
          this.retireSocket(sessionId, sock, error as Boom);
        } else if (code !== DisconnectReason.timedOut) {
          throw error;
        } else if (await this.probeSocket(sessionId, sock) && this.sessions.get(sessionId) === sock) {
          throw new ServiceUnavailableException({
            error: 'WA_REQUEST_TIMEOUT',
            deliveryUncertain: true,
            message: 'The WhatsApp request timed out. Check the message status before retrying.',
            sessionId,
            status: 'connected',
          });
        }
      }
      // If the WebSocket closed before Baileys emitted its close update, retire it now.
      if (this.sessions.get(sessionId) === sock && !sock.ws.isOpen) {
        this.retireSocket(sessionId, sock, new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed }));
      }
      throw this.sessionUnavailable(sessionId, true);
    }
  }

  private async sendMessage(sessionId: string, ...args: Parameters<WASocket['sendMessage']>) {
    const socket = this.getSocket(sessionId);
    await reserveSendSlot(
      () => this.sendWindow.get(sessionId) ?? [],
      (window) => this.sendWindow.set(sessionId, window),
      () => this.sessionConfigs.get(sessionId)?.max_messages_per_minute ?? 0,
      () => {
        if (this.getSocket(sessionId) !== socket) throw this.sessionUnavailable(sessionId);
      },
    );
    return this.runSocketOperation(sessionId, (sock) => sock.sendMessage(...args));
  }

  private async applyRandomDelay(sessionId: string): Promise<void> {
    const config = this.sessionConfigs.get(sessionId) ?? SESSION_CONFIG_DEFAULTS;
    const { random_delay_min_ms: min, random_delay_max_ms: max } = config;
    if (min === 0 && max === 0) return;
    const delay = min + Math.floor(Math.random() * (max - min + 1));
    await new Promise((resolve) => setTimeout(resolve, delay));
  }

  // ─── Proxy helpers ─────────────────────────────────────────────────────

  // TCP-only preflight: proves the proxy host is reachable before a session
  // slot is consumed. Does not perform the SOCKS5 / HTTP CONNECT handshake —
  // that happens inside Baileys. Intentional trade-off documented in design doc.
  private preflightProxy(proxyUrl: string): Promise<void> {
    const { hostname, port, protocol } = new URL(proxyUrl);
    const portNum = parseInt(port || (protocol === 'https:' ? '443' : '80'), 10);
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: hostname, port: portNum });
      const timer = setTimeout(() => { sock.destroy(); reject(new Error('timeout')); }, 5000);
      sock.on('connect', () => { clearTimeout(timer); sock.destroy(); resolve(); });
      sock.on('error', (err) => { clearTimeout(timer); reject(err); });
    });
  }

  // NOTE: No SSRF check is applied here. WaSphere is self-hosted — the operator
  // who supplies the proxy URL IS the server owner and controls the network.
  // This is the same trust boundary as MAX_SESSIONS and X-Api-Token.
  // If a multi-tenant hosted mode is ever added, revisit this decision.
  private buildProxyAgent(proxyUrl: string): https.Agent {
    const { protocol } = new URL(proxyUrl);
    if (protocol === 'socks5:') return new SocksProxyAgent(proxyUrl) as unknown as https.Agent;
    return new HttpsProxyAgent(proxyUrl) as unknown as https.Agent;
  }

  // ─── Session lifecycle ──────────────────────────────────────────────────

  async createSession(sessionId: string, proxy?: string, config?: Partial<SessionConfig>): Promise<SessionInfo> {
    // Idempotency first — existing session short-circuits before any network I/O.
    if (this.deleting.has(sessionId)) throw new ConflictException('Session deletion is in progress');
    if (this.sessionInfo.has(sessionId)) {
      return this.getSessionInfo(sessionId);
    }

    // Preflight TCP check before consuming a session slot or writing any state.
    // On failure: 422 — slot not consumed, proxy.json not written.
    if (proxy) {
      try {
        await this.preflightProxy(proxy);
      } catch (err: any) {
        console.warn(`[${sessionId}] Proxy preflight failed: ${err.message}`);
        throw new HttpException(
          { message: 'Proxy unreachable or timed out', code: 'PROXY_PREFLIGHT_FAILED' },
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      }
    }

    // Preflight may have yielded while another request changed this ID.
    if (this.deleting.has(sessionId)) throw new ConflictException('Session deletion is in progress');
    if (this.sessionInfo.has(sessionId)) return this.getSessionInfo(sessionId);

    const maxSessions = parseInt(process.env.MAX_SESSIONS ?? '10', 10);
    if (this.sessionInfo.size >= maxSessions) {
      throw new HttpException({ message: 'Maximum session limit reached' }, HttpStatus.TOO_MANY_REQUESTS);
    }

    const initialConfig: SessionConfig = { ...SESSION_CONFIG_DEFAULTS, ...config };

    this.sessionInfo.set(sessionId, {
      id: sessionId,
      status: 'connecting',
      retryCount: 0,
      lastDisconnectReason: null,
      proxy,
      config: initialConfig,
    });

    await this.startSocket(sessionId, proxy, config);
    return this.getSessionInfo(sessionId);
  }

  getSessionInfo(sessionId: string): SessionInfo {
    const info = this.sessionInfo.get(sessionId);
    if (!info) throw new NotFoundException(`Session ${sessionId} not found`);

    // Ensure config is always present (falls back to in-memory map or defaults)
    const config = this.sessionConfigs.get(sessionId) ?? SESSION_CONFIG_DEFAULTS;
    const infoWithConfig: SessionInfo = { ...info, config };

    if (infoWithConfig.status === 'qr_ready' && infoWithConfig.qrExpiresAt && new Date() > infoWithConfig.qrExpiresAt) {
      const expired: SessionInfo = { ...infoWithConfig, status: 'qr_expired', qrCode: undefined };
      this.sessionInfo.set(sessionId, expired);
      return expired;
    }

    return infoWithConfig;
  }

  getAllSessions(): SessionInfo[] {
    return Array.from(this.sessionInfo.values());
  }

  async deleteSession(sessionId: string): Promise<void> {
    if (!this.sessionInfo.has(sessionId)) {
      throw new NotFoundException(`Session ${sessionId} not found`);
    }

    if (this.deleting.has(sessionId)) throw new ConflictException('Session deletion is in progress');
    this.deleting.add(sessionId);
    this.socketAttempts.delete(sessionId);
    this.clearSocketProbeTimer(sessionId);
    const timer = this.reconnectTimers.get(sessionId);
    if (timer) clearTimeout(timer);
    this.reconnectTimers.delete(sessionId);

    try {
      const sock = this.sessions.get(sessionId);
      const info = this.sessionInfo.get(sessionId)!;
      this.sessions.delete(sessionId);
      if (sock) {
        if (info.status === 'connected') {
          // Preserve graceful logout, with a bound if the network is down.
          let timeout: ReturnType<typeof setTimeout>;
          try {
            await Promise.race([
              sock.logout().catch(() => {}),
              new Promise<void>((resolve) => { timeout = setTimeout(resolve, 5000); }),
            ]);
          } finally {
            clearTimeout(timeout);
          }
        }
        await sock.end(undefined);
      }

      this.sessionInfo.delete(sessionId);
      this.sessionConfigs.delete(sessionId);
      this.messageCache.delete(sessionId);
      this.emittedPollVotes.delete(sessionId);
      this.qrMeta.delete(sessionId);
      this.sendWindow.delete(sessionId);
      await fs.promises.rm(this.resolveSessionPath(sessionId), { recursive: true, force: true });
      await this.webhookService.fire('session.deleted', sessionId, { sessionId });
    } finally {
      this.deleting.delete(sessionId);
    }
  }

  async logoutSession(sessionId: string): Promise<void> {
    const sock = this.sessions.get(sessionId);
    if (sock) {
      await sock.logout();
    }
  }

  getSessionPath(sessionId: string): string {
    return this.resolveSessionPath(sessionId);
  }

  private protocolVersion(): Promise<[number, number, number]> {
    if (this.versionLookup && Date.now() < this.versionLookupExpiresAt) {
      return this.versionLookup;
    }
    this.versionLookupExpiresAt = Date.now() + 60_000;
    this.versionLookup = (async () => {
      const live = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(4_000) });
      if (live.isLatest) return live.version;
      console.warn('WhatsApp version lookup failed; using the version bundled with Baileys');
      return DEFAULT_CONNECTION_CONFIG.version;
    })();
    return this.versionLookup;
  }

  private async startSocket(sessionId: string, proxy?: string, config?: Partial<SessionConfig>): Promise<void> {
    const attempt = Symbol(sessionId);
    this.socketAttempts.set(sessionId, attempt);
    try {
      await this.initSocket(sessionId, attempt, proxy, config);
    } catch (error) {
      console.error(`[${sessionId}] Could not initialize WhatsApp socket:`, error);
      const info = this.sessionInfo.get(sessionId);
      if (this.socketAttempts.get(sessionId) === attempt && info?.status === 'connecting') {
        this.sessionInfo.set(sessionId, {
          ...info,
          status: 'failed',
          lastError: 'WA Server could not initialize the session. Check server logs before relinking.',
        });
      }
    } finally {
      if (this.socketAttempts.get(sessionId) === attempt) this.socketAttempts.delete(sessionId);
    }
  }

  // ─── Core socket init ──────────────────────────────────────────────────

  private async initSocket(sessionId: string, attempt: symbol, proxy?: string, configFields?: Partial<SessionConfig>): Promise<void> {
    const sessionPath = this.resolveSessionPath(sessionId);
    if (!fs.existsSync(sessionPath)) {
      fs.mkdirSync(sessionPath, { recursive: true });
    }

    // Persist proxy URL alongside session credentials so it survives restarts.
    if (proxy) {
      const proxyFile = path.join(sessionPath, 'proxy.json');
      fs.writeFileSync(proxyFile, JSON.stringify({ proxy }), 'utf8');
    }

    // Persist config if any config fields were supplied at creation time.
    if (configFields && Object.keys(configFields).length > 0) {
      const mergedConfig: SessionConfig = { ...SESSION_CONFIG_DEFAULTS, ...configFields };
      const configFile = path.join(sessionPath, 'config.json');
      const tmpFile = configFile + '.tmp';
      fs.writeFileSync(tmpFile, JSON.stringify(mergedConfig), 'utf8');
      fs.renameSync(tmpFile, configFile);
      this.sessionConfigs.set(sessionId, mergedConfig);
    } else {
      // Apply defaults if not already set (e.g. on reconnect)
      if (!this.sessionConfigs.has(sessionId)) {
        this.sessionConfigs.set(sessionId, { ...SESSION_CONFIG_DEFAULTS });
      }
    }

    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    const version = await this.protocolVersion();
    // A delete or replacement may have occurred while awaiting authentication data.
    if (this.socketAttempts.get(sessionId) !== attempt) return;

    const socketOptions: Parameters<typeof makeWASocket>[0] = {
      version,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, console as any),
      },
      browser: Browsers.macOS('Chrome'),
      markOnlineOnConnect: false,
      cachedGroupMetadata: async () => undefined,
      retryRequestDelayMs: 2000,
      // Required for Signal Protocol retries (e.g. poll vote decryption from @lid devices)
      getMessage: async (key) => this.cachedMessage(sessionId, key)?.message ?? undefined,
    };

    if (proxy) {
      socketOptions.agent = this.buildProxyAgent(proxy);
    }

    const sock = makeWASocket(socketOptions);

    this.sessions.set(sessionId, sock);

    // ─── Event Listeners ────────────────────────────────────────────

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      await this.handleConnectionUpdate(sessionId, sock, update);
    });

    sock.ev.on('messages.upsert', async (m) => {
      // Cache all messages (including own) so getMessage() works during Signal retries
      for (const msg of m.messages) {
        this.cacheMessage(sessionId, msg);
      }
      await this.handleIncomingMessages(sessionId, m);
    });

    sock.ev.on('messages.update', async (updates) => {
      await this.webhookService.fire('messages.update', sessionId, updates.map(sanitizeMessageUpdate));
      if (!(this.sessionConfigs.get(sessionId) ?? SESSION_CONFIG_DEFAULTS).receive_enabled) return;
      for (const { key, update } of updates) {
        for (const pollUpdate of update.pollUpdates ?? []) {
          const voter = pollUpdate.pollUpdateMessageKey;
          if (!voter || voter.fromMe || !pollUpdate.vote) continue;
          await this.emitPollVote(sessionId, key, pollUpdate, {
            key: voter,
            messageTimestamp: pollUpdate.senderTimestampMs
              ? Math.floor(Number(pollUpdate.senderTimestampMs) / 1_000) : undefined,
          });
        }
      }
    });

    sock.ev.on('message-receipt.update', async (updates) => {
      await this.webhookService.fire('message.receipt', sessionId, updates.map(sanitizeReceipt));
    });

    sock.ev.on('presence.update', async (update) => {
      await this.webhookService.fire('presence.update', sessionId, update);
    });

    sock.ev.on('groups.update', async (updates) => {
      await this.webhookService.fire('groups.update', sessionId, updates);
    });

    sock.ev.on('group-participants.update', async (update) => {
      await this.webhookService.fire('group.participants.update', sessionId, update);
    });

    sock.ev.on('contacts.update', async (updates) => {
      await this.webhookService.fire('contacts.update', sessionId, updates);
    });

    sock.ev.on('call', async (calls) => {
      await this.webhookService.fire('call', sessionId, calls);
    });
  }

  // ─── Connection state handler ──────────────────────────────────────────

  private probeSocket(sessionId: string, sock: WASocket): Promise<boolean> {
    const pending = this.socketProbes.get(sock);
    if (pending) return pending;

    const probe = this.checkSocketResponse(sessionId, sock).finally(() => this.socketProbes.delete(sock));
    this.socketProbes.set(sock, probe);
    return probe;
  }

  private async checkSocketResponse(sessionId: string, sock: WASocket): Promise<boolean> {
    try {
      // Use the same IQ as Baileys' keep-alive, with a bounded wait for a tagged reply.
      const response = await sock.query({
        tag: 'iq',
        attrs: { to: S_WHATSAPP_NET, type: 'get', xmlns: 'w:p' },
        content: [{ tag: 'ping', attrs: {} }],
      }, SOCKET_PROBE_TIMEOUT_MS);
      if (!response || !('tag' in response) || response.tag !== 'iq' || response.attrs.type !== 'result') {
        throw new Error('Unexpected WhatsApp ping response');
      }
    } catch {
      if (this.sessions.get(sessionId) === sock) {
        this.retireSocket(sessionId, sock, new Boom(SOCKET_UNRESPONSIVE, { statusCode: DisconnectReason.timedOut }));
      }
      return false;
    }

    const info = this.sessionInfo.get(sessionId);
    if (!info || this.sessions.get(sessionId) !== sock) return false;
    this.sessionInfo.set(sessionId, { ...info, lastSocketAckAt: new Date() });
    return true;
  }

  private clearSocketProbeTimer(sessionId: string): void {
    clearTimeout(this.socketProbeTimers.get(sessionId));
    this.socketProbeTimers.delete(sessionId);
  }

  private scheduleSocketProbe(sessionId: string, sock: WASocket): void {
    const timer = setTimeout(async () => {
      if (this.sessions.get(sessionId) !== sock) return;
      this.socketProbeTimers.delete(sessionId);
      if (await this.probeSocket(sessionId, sock) && this.sessions.get(sessionId) === sock) {
        this.scheduleSocketProbe(sessionId, sock);
      }
    }, SOCKET_PROBE_INTERVAL_MS);
    timer.unref();
    this.socketProbeTimers.set(sessionId, timer);
  }

  private async handleConnectionUpdate(
    sessionId: string,
    sock: WASocket,
    update: Partial<BaileysEventMap['connection.update']>,
  ) {
    const { connection, lastDisconnect, qr } = update;
    const info = this.sessionInfo.get(sessionId);
    if (!info || this.sessions.get(sessionId) !== sock) return;

    // New QR code generated
    if (qr) {
      const qrBase64 = await QRCode.toDataURL(qr);
      const current = this.sessionInfo.get(sessionId);
      if (this.sessions.get(sessionId) !== sock || !current ||
          current.status === 'connected' || this.socketProbes.has(sock)) return;
      const generatedAt = new Date();
      this.qrMeta.set(sessionId, { generatedAt });
      this.sessionInfo.set(sessionId, {
        ...current,
        status: 'qr_ready',
        qrCode: qrBase64,
        qrExpiresAt: new Date(generatedAt.getTime() + 60_000),
      });

      await this.webhookService.fire('session.qr', sessionId, {
        qrCode: qrBase64,
        qrString: qr,
      });

      console.log(`[${sessionId}] QR code ready — scan with WhatsApp`);
    }

    // A WebSocket can be open while the peer no longer answers WhatsApp IQs.
    if (connection === 'open') {
      if (info.status === 'connected' || this.socketProbes.has(sock)) return;
      this.qrMeta.delete(sessionId);
      this.sessionInfo.set(sessionId, {
        ...info,
        status: 'connecting',
        qrCode: undefined,
        qrExpiresAt: undefined,
      });
      if (!await this.probeSocket(sessionId, sock) || this.sessions.get(sessionId) !== sock) return;

      const user = sock.user;
      this.sessionInfo.set(sessionId, {
        ...this.sessionInfo.get(sessionId)!,
        status: 'connected',
        qrCode: undefined,
        qrExpiresAt: undefined,
        phoneNumber: user?.id?.split(':')[0],
        name: user?.name,
        connectedAt: new Date(),
        retryCount: 0,
        lastError: null,
      });
      this.scheduleSocketProbe(sessionId, sock);

      await this.webhookService.fire('session.connected', sessionId, {
        phoneNumber: user?.id?.split(':')[0],
        name: user?.name,
      });

      console.log(`[${sessionId}] Connected — ${user?.name} (${user?.id})`);
    }

    // Disconnected
    if (connection === 'close') {
      const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
      const rawReason: string =
        (lastDisconnect?.error as any)?.output?.payload?.error ?? String(statusCode ?? 'unknown');
      const safeReason = sanitiseReason(String(statusCode ?? rawReason));
      const probeFailed = lastDisconnect?.error?.message === SOCKET_UNRESPONSIVE;
      const lastError = statusCode === 405 ? PAIRING_REJECTED
        : statusCode === DisconnectReason.connectionReplaced
          ? 'WhatsApp replaced this connection. Check for another server using the same session.'
          : safeReason;
      const disconnectedInfo: SessionInfo = {
        ...info,
        qrCode: undefined,
        qrExpiresAt: undefined,
        lastDisconnectReason: safeReason,
        lastDisconnectCode: statusCode ?? null,
        lastDisconnectAt: lastDisconnect?.date ?? new Date(),
        lastError,
      };
      this.clearSocketProbeTimer(sessionId);
      this.sessions.delete(sessionId);
      this.qrMeta.delete(sessionId);
      const isLoggedOut = statusCode === DisconnectReason.loggedOut;

      console.log(`[${sessionId}] Disconnected — code: ${statusCode}, reason: ${rawReason}`);

      if (isLoggedOut) {
        // User explicitly logged out — don't reconnect, clean up
        this.sessionInfo.set(sessionId, { ...disconnectedInfo, status: 'logged_out' });
        await this.webhookService.fire('session.logged_out', sessionId, {});
        return;
      }

      const newRetryCount = (info.retryCount ?? 0) + 1;
      const isAuthFailure = statusCode === 405 || statusCode === DisconnectReason.connectionReplaced
        || rawReason === 'loggedOut' || rawReason === 'badSession';
      const maxAttempts = parseInt(process.env.MAX_RECONNECT_ATTEMPTS ?? '5', 10);

      if (isAuthFailure || newRetryCount >= maxAttempts) {
        const failureMessage = probeFailed
          ? `${SOCKET_UNRESPONSIVE} Reconnect attempts exhausted. Check WA Server logs and network connectivity.`
          : lastError;
        this.sessionInfo.set(sessionId, {
          ...disconnectedInfo,
          status: 'failed',
          lastError: failureMessage,
          retryCount: newRetryCount,
        });
        await this.webhookService.fire('session.failed', sessionId, {
          sessionId,
          reason: safeReason,
          lastDisconnectCode: statusCode ?? null,
          lastError: failureMessage,
          retryCount: newRetryCount,
        });
        console.error(`[${sessionId}] Session failed — reason: ${rawReason}, retryCount: ${newRetryCount}`);
        return;
      }

      // Network issue, WA update, etc. — reconnect with backoff
      const pending: SessionInfo = {
        ...disconnectedInfo,
        status: 'disconnected',
        lastError: probeFailed ? `${SOCKET_UNRESPONSIVE} Reconnecting automatically.` : lastError,
        retryCount: newRetryCount,
      };
      this.sessionInfo.set(sessionId, pending);

      const delay = Math.min(300_000, this.RETRY_DELAY_MS * 2 ** info.retryCount);
      console.log(
        `[${sessionId}] Reconnecting in ${delay}ms (attempt ${newRetryCount}/${maxAttempts})`,
      );

      const timer = setTimeout(() => {
        this.reconnectTimers.delete(sessionId);
        const current = this.sessionInfo.get(sessionId);
        if (!current || current.status !== 'disconnected' || this.deleting.has(sessionId)) return;
        this.sessionInfo.set(sessionId, { ...current, status: 'connecting' });
        void this.startSocket(sessionId, current.proxy);
      }, delay);
      this.reconnectTimers.set(sessionId, timer);
      await this.webhookService.fire('session.disconnected', sessionId, { reason: safeReason });
    }
  }

  // ─── Incoming messages handler ──────────────────────────────────────────

  private async handleIncomingMessages(
    sessionId: string,
    { messages, type }: BaileysEventMap['messages.upsert'],
  ) {
    if (type !== 'notify') return; // ignore history sync

    for (const msg of messages) {
      if (msg.key.fromMe) continue; // ignore own messages

      const config = this.sessionConfigs.get(sessionId) ?? SESSION_CONFIG_DEFAULTS;

      if (!config.receive_enabled) continue; // early exit — webhook not fired

      if (config.auto_read_on_receive) {
        const sock = this.sessions.get(sessionId);
        if (sock) {
          await sock.readMessages([msg.key]).catch(() => {});
        }
      }

      // Poll votes arrive as an encrypted pollUpdateMessage — decrypt + emit
      // a dedicated event, then skip the generic content path.
      if (msg.message?.pollUpdateMessage) {
        await this.handlePollVote(sessionId, msg);
        continue;
      }

      const contentType = getContentType(msg.message || {});
      // Skip non-renderable wrapper/protocol messages (e.g. album child wrappers,
      // sender-key distribution) — they leak in when sending media and otherwise
      // show up as an empty "associatedChildMessage" bubble.
      if (
        contentType === 'associatedChildMessage' ||
        contentType === 'senderKeyDistributionMessage' ||
        contentType === 'protocolMessage' ||
        contentType === 'messageContextInfo'
      ) {
        continue;
      }
      const { senderJid, senderPn, senderLid, isGroup } = senderAddress(msg.key);
      const avatarUrl = await this.getAvatarUrl(sessionId, senderJid ?? '');

      const basePayload = {
        messageId: msg.key.id,
        from: msg.key.remoteJid,
        sender: msg.key.participant || msg.key.remoteJid,
        senderJid: senderJid ?? msg.key.remoteJid,
        senderPn,
        senderLid,
        avatarUrl,
        isGroup,
        timestamp: msg.messageTimestamp,
        type: contentType,
      };

      // Extract message content by type
      let content: any = {};

      if (contentType === 'conversation' || contentType === 'extendedTextMessage') {
        content.text = msg.message?.conversation || msg.message?.extendedTextMessage?.text;
      } else if (contentType === 'imageMessage') {
        content.caption = msg.message?.imageMessage?.caption;
        content.mimetype = msg.message?.imageMessage?.mimetype;
        content.mediaKey = msg.message?.imageMessage?.mediaKey;
      } else if (contentType === 'videoMessage') {
        content.caption = msg.message?.videoMessage?.caption;
        content.mimetype = msg.message?.videoMessage?.mimetype;
      } else if (contentType === 'audioMessage') {
        content.isVoiceNote = msg.message?.audioMessage?.ptt;
        content.mimetype = msg.message?.audioMessage?.mimetype;
        content.seconds = msg.message?.audioMessage?.seconds;
      } else if (contentType === 'documentMessage') {
        content.fileName = msg.message?.documentMessage?.fileName;
        content.mimetype = msg.message?.documentMessage?.mimetype;
        content.pageCount = msg.message?.documentMessage?.pageCount;
      } else if (contentType === 'locationMessage') {
        content.latitude = msg.message?.locationMessage?.degreesLatitude;
        content.longitude = msg.message?.locationMessage?.degreesLongitude;
        content.name = msg.message?.locationMessage?.name;
        content.address = msg.message?.locationMessage?.address;
      } else if (contentType === 'contactMessage') {
        content.displayName = msg.message?.contactMessage?.displayName;
        content.vcard = msg.message?.contactMessage?.vcard;
      } else if (contentType === 'stickerMessage') {
        content.isAnimated = msg.message?.stickerMessage?.isAnimated;
      } else if (contentType === 'pollCreationMessage') {
        content.name = msg.message?.pollCreationMessage?.name;
        content.options = msg.message?.pollCreationMessage?.options?.map((o) => o.optionName);
      } else if (contentType === 'reactionMessage') {
        content.reaction = msg.message?.reactionMessage?.text;
        content.replyMessageId = msg.message?.reactionMessage?.key?.id;
      }

      const reply = getInteractiveResponse(msg.message);
      const outType = reply ? 'conversation' : contentType;
      if (reply) {
        content.text = (reply.type === 'list' ? reply.title : reply.text) || reply.id;
        content.selectionId = reply.id;
        content.interactiveKind = reply.type === 'list' || (reply.type === 'native_flow' && reply.name === 'single_select')
          ? 'list_reply' : reply.type === 'buttons' ? 'button_reply' : 'quick_reply';
        if (reply.type === 'list') content.selectionDescription = reply.description;
        if (reply.quotedId) content.quotedMessageId = reply.quotedId;
      }

      // Download media (image/sticker/video/voice/audio/document) inline so the
      // inbox can show or play it.
      if (
        contentType === 'imageMessage' ||
        contentType === 'stickerMessage' ||
        contentType === 'videoMessage' ||
        contentType === 'audioMessage' ||
        contentType === 'documentMessage'
      ) {
        const dataUri = await this.downloadInboundMedia(sessionId, msg, contentType);
        if (dataUri) content.dataUri = dataUri;
      }

      // Check if it's a reply/quoted message
      const quotedMsg = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
      if (quotedMsg) {
        content.quotedMessageId = msg.message?.extendedTextMessage?.contextInfo?.stanzaId;
      }

      await this.webhookService.fire('message.received', sessionId, {
        ...basePayload,
        type: outType,
        content,
        message: sanitizeMessage(msg),
      });
    }
  }

  /**
   * Best-effort WhatsApp profile-picture URL for a contact, cached per session
   * with a TTL. Returns null when the contact has no picture or it is private.
   * Never throws — avatars are non-critical and must not block ingestion.
   */
  private async getAvatarUrl(sessionId: string, jid: string): Promise<string | null> {
    if (!jid) return null;
    const cacheKey = `${sessionId}:${jid}`;
    const hit = this.avatarCache.get(cacheKey);
    if (hit && Date.now() - hit.at < this.AVATAR_TTL_MS) return hit.url;

    const sock = this.sessions.get(sessionId);
    if (!sock) return hit?.url ?? null;

    const pending = this.avatarRequests.get(cacheKey);
    if (pending) return pending;
    this.avatarCache.delete(cacheKey);
    const request = sock.profilePictureUrl(jid, 'image')
      .then((url) => url ?? null, () => null)
      .then((url) => {
        if (this.sessions.get(sessionId) === sock) {
          if (this.avatarCache.size >= this.AVATAR_CACHE_LIMIT) {
            this.avatarCache.delete(this.avatarCache.keys().next().value!);
          }
          this.avatarCache.set(cacheKey, { url, at: Date.now() });
        }
        return url;
      })
      .finally(() => this.avatarRequests.delete(cacheKey));
    this.avatarRequests.set(cacheKey, request);
    return request;
  }

  /**
   * Downloads inbound visual media (image/sticker) and returns it as a base64
   * data URI (≤5 MB) for inline display. Best-effort: never throws.
   */
  private async downloadInboundMedia(
    sessionId: string,
    msg: WAMessage,
    type: string,
  ): Promise<string | null> {
    const CAP = 16 * 1024 * 1024; // 16 MB inline cap (data URI); larger -> skip
    try {
      const sock = this.sessions.get(sessionId);
      if (!sock) return null;
      const m = msg.message;
      const media =
        type === 'imageMessage' ? m?.imageMessage
        : type === 'stickerMessage' ? m?.stickerMessage
        : type === 'videoMessage' ? m?.videoMessage
        : type === 'audioMessage' ? m?.audioMessage
        : type === 'documentMessage' ? m?.documentMessage
        : null;
      if (!media) return null;
      const declared = Number((media as { fileLength?: number | Long }).fileLength ?? 0);
      if (declared && declared > CAP) return null; // skip large files

      const buffer = (await downloadMediaMessage(
        msg,
        'buffer',
        {},
        { logger: console as never, reuploadRequest: sock.updateMediaMessage },
      )) as Buffer;
      if (!buffer || buffer.length > CAP) return null;

      const fallback =
        type === 'stickerMessage' ? 'image/webp'
        : type === 'videoMessage' ? 'video/mp4'
        : type === 'audioMessage' ? 'audio/ogg'
        : type === 'documentMessage' ? 'application/octet-stream'
        : 'image/jpeg';
      const mime = (media as { mimetype?: string }).mimetype || fallback;
      return `data:${mime};base64,${buffer.toString('base64')}`;
    } catch (err) {
      console.warn(`[Media] download failed session=${sessionId} type=${type}: ${String(err)}`);
      return null;
    }
  }

  /**
   * Decrypts an inbound poll vote against the cached original poll message and
   * emits a `message.received` event of type `poll_vote` carrying the resolved
   * option names. Best-effort: poll decryption is fragile (needs the original
   * poll's secret in cache), so any failure is logged and swallowed.
   */
  private async handlePollVote(sessionId: string, msg: WAMessage): Promise<void> {
    try {
      const update = msg.message?.pollUpdateMessage;
      const creationKey = update?.pollCreationMessageKey;
      if (!creationKey?.id || !update?.vote) return;

      // The CACHED poll message holds the secret + the true author. Its
      // key.fromMe tells us who created the poll — the vote's
      // pollCreationMessageKey does NOT (it's from the voter's perspective, so
      // fromMe is always false there).
      const cachedPoll = this.cachedMessage(sessionId, { ...creationKey, remoteJid: msg.key.remoteJid, remoteJidAlt: msg.key.remoteJidAlt }, false);
      const pollContent = cachedPoll?.message;
      const encKey = pollContent?.messageContextInfo?.messageSecret;
      if (!pollContent || !encKey) return; // poll not in cache — cannot decrypt

      const sock = this.sessions.get(sessionId);
      const meId = sock?.user?.id ? jidNormalizedUser(sock.user.id) : '';
      const myLid = (sock?.user as { lid?: string } | undefined)?.lid;
      const meLid = myLid ? jidNormalizedUser(myLid) : '';

      // Voter + creator can each be addressed by LID or phone-number (PN).
      // Per Baileys issue #2342 the winning combo for current WhatsApp is
      // creator=LID + voter=PN, so we list those first.
      const voter = senderAddress(msg.key);
      const author = senderAddress(cachedPoll.key);
      const creators = cachedPoll.key.fromMe
        ? [...new Set([meLid, meId].filter(Boolean))]
        : [...new Set([author.senderLid, author.senderPn, getKeyAuthor(cachedPoll.key, meId)].filter(Boolean))];
      const voters = [...new Set([voter.senderPn, voter.senderLid].filter(Boolean))];

      let voteMsg: ReturnType<typeof decryptPollVote> | undefined;
      let lastErr: unknown;
      outer: for (const pollCreatorJid of creators) {
        for (const voterJid of voters) {
          try {
            voteMsg = decryptPollVote(update.vote, {
              pollEncKey: encKey,
              pollCreatorJid,
              pollMsgId: creationKey.id,
              voterJid,
            });
            console.log(`[PollVote] OK creator=${pollCreatorJid} voter=${voterJid}`);
            break outer;
          } catch (e) {
            lastErr = e;
          }
        }
      }
      if (!voteMsg) {
        console.warn(
          `[PollVote] all combos failed session=${sessionId} ` +
            `meId=${meId} meLid=${meLid || '(none)'} encKey=${encKey ? 'yes' : 'NO'} ` +
            `creators=${JSON.stringify(creators)} voters=${JSON.stringify(voters)} ` +
            `creationKey=${JSON.stringify({ id: creationKey.id, fromMe: creationKey.fromMe, participant: creationKey.participant, remoteJid: creationKey.remoteJid })} ` +
            `err=${String(lastErr)}`,
        );
        return;
      }

      await this.emitPollVote(sessionId, cachedPoll.key, {
        pollUpdateMessageKey: msg.key,
        vote: voteMsg,
        senderTimestampMs: update.senderTimestampMs,
      }, msg);
    } catch (err) {
      console.warn(`[PollVote] decode failed session=${sessionId}: ${String(err)}`);
    }
  }

  private async emitPollVote(sessionId: string, pollKey: WAMessageKey, vote: proto.IPollUpdate, message: WAMessage) {
    const poll = this.cachedMessage(sessionId, pollKey, false);
    const messageId = message.key.id;
    if (!poll?.message || !pollKey.id || !messageId || !vote.vote) return;
    const { senderJid, senderPn, senderLid, isGroup } = senderAddress(message.key);
    if (!senderJid || !message.key.remoteJid) return;

    // A vote can arrive as both a raw message and the decrypted update in v7.
    const voteId = JSON.stringify([pollKey.id, messageId]);
    const emitted = this.emittedPollVotes.get(sessionId) ?? new Set<string>();
    if (emitted.has(voteId)) return;

    const me = this.sessions.get(sessionId)?.user?.id;
    const options = getAggregateVotesInPollMessage(
      { message: poll.message, pollUpdates: [vote] },
      me && jidNormalizedUser(me),
    );
    const selected = options.filter((option) => option.voters.length > 0).map((option) => option.name);
    if (!options.length) return;
    const pollName = poll.message.pollCreationMessage?.name ?? poll.message.pollCreationMessageV3?.name;
    emitted.add(voteId);
    if (emitted.size > 2_000) emitted.delete(emitted.values().next().value!);
    this.emittedPollVotes.set(sessionId, emitted);

    await this.webhookService.fire('message.received', sessionId, {
      messageId,
      from: message.key.remoteJid,
      sender: message.key.participant || message.key.remoteJid,
      senderJid,
      senderPn,
      senderLid,
      avatarUrl: await this.getAvatarUrl(sessionId, senderJid),
      isGroup,
      timestamp: message.messageTimestamp,
      type: 'poll_vote',
      content: {
        pollMessageId: pollKey.id,
        pollName,
        selectedOptions: selected,
        text: selected.length ? `🗳️ Voted: ${selected.join(', ')}` : '🗳️ Cleared their vote',
      },
      message: sanitizeMessage(message),
    });
    await this.webhookService.fire('poll.vote', sessionId, {
      pollMessageId: pollKey.id,
      pollName,
      selectedOptions: selected,
      voter: { jid: senderJid, phone: senderPn?.split('@')[0] ?? '' },
      messageId,
      timestamp: message.messageTimestamp,
    });
  }

  // ─── Session restore on restart ────────────────────────────────────────

  private async restoreAllSessions() {
    if (!fs.existsSync(this.sessionsDir)) return;

    const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
    const sessionDirs = fs.readdirSync(this.sessionsDir);

    for (const sessionId of sessionDirs) {
      if (!SESSION_ID_RE.test(sessionId)) {
        console.warn(`[Restore] Skipping invalid session directory: ${sessionId}`);
        continue;
      }

      let sessionPath: string;
      try {
        sessionPath = this.resolveSessionPath(sessionId);
      } catch {
        console.warn(`[Restore] Skipping invalid session directory: ${sessionId}`);
        continue;
      }

      // Reject symlinked session directories — lstatSync does not follow symlinks
      if (!fs.lstatSync(sessionPath).isDirectory()) continue;

      // Only restore if creds file exists (means it was authenticated before)
      const credsFile = path.join(sessionPath, 'creds.json');
      if (!fs.existsSync(credsFile)) continue;

      // Reject symlinked creds.json — protects shared-host deployments from
      // arbitrary file reads via crafted symlinks inside the sessions directory
      if (fs.lstatSync(credsFile).isSymbolicLink()) {
        console.warn(`[Restore] Skipping ${sessionId} — symlinked creds.json rejected`);
        continue;
      }

      // Read proxy.json if present — same symlink guard as creds.json
      let restoredProxy: string | undefined;
      const proxyFile = path.join(sessionPath, 'proxy.json');
      if (fs.existsSync(proxyFile)) {
        if (fs.lstatSync(proxyFile).isSymbolicLink()) {
          console.warn(`[Restore] Skipping ${sessionId} — symlinked proxy.json rejected`);
          continue;
        }
        try {
          const raw = JSON.parse(fs.readFileSync(proxyFile, 'utf8'));
          if (typeof raw.proxy === 'string') restoredProxy = raw.proxy;
        } catch {
          console.warn(`[Restore] ${sessionId} — malformed proxy.json, restoring without proxy`);
        }
      }

      // Read config.json if present — same symlink guard as creds.json and proxy.json
      let restoredConfig: SessionConfig;
      const configFile = path.join(sessionPath, 'config.json');
      if (fs.existsSync(configFile)) {
        if (fs.lstatSync(configFile).isSymbolicLink()) {
          console.warn(`[Restore] Skipping ${sessionId} — symlinked config.json rejected`);
          continue;
        }
        try {
          const raw = JSON.parse(fs.readFileSync(configFile, 'utf8'));
          restoredConfig = { ...SESSION_CONFIG_DEFAULTS, ...raw };
        } catch {
          console.warn(`[${sessionId}] Malformed config.json — using defaults`);
          restoredConfig = { ...SESSION_CONFIG_DEFAULTS };
        }
      } else {
        restoredConfig = { ...SESSION_CONFIG_DEFAULTS };
      }
      this.sessionConfigs.set(sessionId, restoredConfig);

      console.log(`[Restore] Restoring session: ${sessionId}${restoredProxy ? ` (proxy: ${restoredProxy})` : ''}`);
      this.sessionInfo.set(sessionId, {
        id: sessionId,
        status: 'connecting',
        retryCount: 0,
        lastDisconnectReason: null,
        proxy: restoredProxy,
        config: restoredConfig,
      });

      void this.startSocket(sessionId, restoredProxy);
    }
  }

  // ─── Messaging: send ──────────────────────────────────────────────────

  async sendText(
    sessionId: string,
    to: string,
    text: string,
    quotedMessageId?: string,
  ): Promise<SendResult> {
    this.getSocket(sessionId);
    await this.applyRandomDelay(sessionId);
    const jid = this.toJid(to);

    const options: any = {};
    if (quotedMessageId) {
      const quotedMsg = this.cachedMessage(sessionId, { id: quotedMessageId, remoteJid: jid }, false);
      options.quoted = quotedMsg ?? { key: { id: quotedMessageId } };
    }

    const result = await this.sendMessage(sessionId, jid, { text }, options);
    return { messageId: result?.key?.id, status: 'sent' };
  }

  async sendImage(
    sessionId: string,
    to: string,
    imageUrl: string,
    caption?: string,
  ): Promise<SendResult> {
    this.getSocket(sessionId);
    await this.applyRandomDelay(sessionId);
    const jid = this.toJid(to);
    const imageBuffer = await resolveMediaBuffer(imageUrl, 10 * 1024 * 1024);
    const result = await this.sendMessage(sessionId, jid, {
      image: imageBuffer,
      caption: caption || '',
    });
    return { messageId: result?.key?.id, status: 'sent' };
  }

  async sendVideo(
    sessionId: string,
    to: string,
    videoUrl: string,
    caption?: string,
  ): Promise<SendResult> {
    this.getSocket(sessionId);
    await this.applyRandomDelay(sessionId);
    const jid = this.toJid(to);
    const videoBuffer = await resolveMediaBuffer(videoUrl, 100 * 1024 * 1024);
    const result = await this.sendMessage(sessionId, jid, {
      video: videoBuffer,
      caption: caption || '',
    });
    return { messageId: result?.key?.id, status: 'sent' };
  }

  async sendAudio(
    sessionId: string,
    to: string,
    audioUrl: string,
    isVoiceNote: boolean = false,
  ): Promise<SendResult> {
    this.getSocket(sessionId);
    await this.applyRandomDelay(sessionId);
    const jid = this.toJid(to);
    const audioBuffer = await resolveMediaBuffer(audioUrl, 25 * 1024 * 1024);
    const result = await this.sendMessage(sessionId, jid, {
      audio: audioBuffer,
      mimetype: this.audioMimetype(audioUrl, isVoiceNote),
      ptt: isVoiceNote,
    });
    return { messageId: result?.key?.id, status: 'sent' };
  }

  async sendDocument(
    sessionId: string,
    to: string,
    docUrl: string,
    fileName: string,
    mimetype: string,
  ): Promise<SendResult> {
    this.getSocket(sessionId);
    await this.applyRandomDelay(sessionId);
    const jid = this.toJid(to);
    const docBuffer = await resolveMediaBuffer(docUrl, 100 * 1024 * 1024);
    const result = await this.sendMessage(sessionId, jid, {
      document: docBuffer,
      fileName,
      mimetype,
    });
    return { messageId: result?.key?.id, status: 'sent' };
  }

  async sendSticker(sessionId: string, to: string, stickerUrl: string): Promise<SendResult> {
    this.getSocket(sessionId);
    await this.applyRandomDelay(sessionId);
    const jid = this.toJid(to);
    const stickerBuffer = await resolveMediaBuffer(stickerUrl, 10 * 1024 * 1024);
    const result = await this.sendMessage(sessionId, jid, {
      sticker: stickerBuffer,
    });
    return { messageId: result?.key?.id, status: 'sent' };
  }

  async sendLocation(
    sessionId: string,
    to: string,
    latitude: number,
    longitude: number,
    name?: string,
    address?: string,
  ): Promise<SendResult> {
    this.getSocket(sessionId);
    await this.applyRandomDelay(sessionId);
    const jid = this.toJid(to);
    const result = await this.sendMessage(sessionId, jid, {
      location: {
        degreesLatitude: latitude,
        degreesLongitude: longitude,
        name: name || '',
        address: address || '',
      },
    });
    return { messageId: result?.key?.id, status: 'sent' };
  }

  async sendContact(
    sessionId: string,
    to: string,
    displayName: string,
    phoneNumber: string,
  ): Promise<SendResult> {
    this.getSocket(sessionId);
    await this.applyRandomDelay(sessionId);
    const jid = this.toJid(to);
    const normalizedPhone = phoneNumber.replace(/^\+/, '');
    const vcard =
      `BEGIN:VCARD\nVERSION:3.0\nFN:${displayName}\nTEL;type=CELL;type=VOICE;waid=${normalizedPhone}:+${normalizedPhone}\nEND:VCARD`;
    const result = await this.sendMessage(sessionId, jid, {
      contacts: {
        displayName,
        contacts: [{ displayName, vcard }],
      },
    });
    return { messageId: result?.key?.id, status: 'sent' };
  }

  async sendButtons(
    sessionId: string,
    to: string,
    text: string,
    footer: string,
    buttons: { id: string; text: string }[],
  ): Promise<SendResult> {
    this.getSocket(sessionId);
    await this.applyRandomDelay(sessionId);
    const jid = this.toJid(to);
    const result = await this.sendMessage(sessionId, jid, {
      interactive: {
        body: text,
        footer,
        nativeFlow: { buttons: buttons.map(({ id, text: label }) => ({ type: 'quick_reply', id, text: label })) },
      },
    });
    return { messageId: result?.key?.id, status: 'sent' };
  }

  async sendList(
    sessionId: string,
    to: string,
    title: string,
    text: string,
    buttonText: string,
    sections: { title: string; rows: { id: string; title: string; description?: string }[] }[],
  ): Promise<SendResult> {
    this.getSocket(sessionId);
    await this.applyRandomDelay(sessionId);
    const jid = this.toJid(to);
    const result = await this.sendMessage(sessionId, jid, {
      interactive: {
        header: { title },
        body: text,
        nativeFlow: { buttons: [{ type: 'single_select', title: buttonText, sections }] },
      },
    });
    return { messageId: result?.key?.id, status: 'sent' };
  }

  async sendPoll(
    sessionId: string,
    to: string,
    name: string,
    options: string[],
    selectableCount: number = 1,
  ): Promise<SendResult> {
    this.getSocket(sessionId);
    await this.applyRandomDelay(sessionId);
    const jid = this.toJid(to);
    const result = await this.sendMessage(sessionId, jid, {
      poll: {
        name,
        values: options,
        selectableCount,
      },
    });
    return { messageId: result?.key?.id, status: 'sent' };
  }

  async sendReaction(
    sessionId: string,
    to: string,
    messageId: string,
    emoji: string,
    fromMe?: boolean,
  ): Promise<SendResult> {
    this.getSocket(sessionId);
    await this.applyRandomDelay(sessionId);
    const jid = this.toJid(to);
    const result = await this.sendMessage(sessionId, jid, {
      react: {
        text: emoji,
        // fromMe must be true to react to a message WE sent — otherwise WhatsApp
        // looks for a (non-existent) inbound message with that id and the
        // reaction silently no-ops.
        key: { remoteJid: jid, id: messageId, fromMe: fromMe ?? false },
      },
    });
    return { messageId: result?.key?.id, status: 'sent' };
  }

  async sendGif(
    sessionId: string,
    to: string,
    gifUrl: string,
    caption?: string,
  ): Promise<SendResult> {
    this.getSocket(sessionId);
    await this.applyRandomDelay(sessionId);
    const jid = this.toJid(to);
    // WhatsApp doesn't support .gif — send as mp4 with gifPlayback flag
    const gifBuffer = await resolveMediaBuffer(gifUrl, 100 * 1024 * 1024);
    const result = await this.sendMessage(sessionId, jid, {
      video: gifBuffer,
      caption: caption || '',
      gifPlayback: true,
    });
    return { messageId: result?.key?.id, status: 'sent' };
  }

  async sendViewOnce(
    sessionId: string,
    to: string,
    imageUrl: string,
    caption?: string,
  ): Promise<SendResult> {
    this.getSocket(sessionId);
    await this.applyRandomDelay(sessionId);
    const jid = this.toJid(to);
    const viewOnceBuffer = await resolveMediaBuffer(imageUrl, 10 * 1024 * 1024);
    const result = await this.sendMessage(sessionId, jid, {
      image: viewOnceBuffer,
      caption: caption || '',
      viewOnce: true,
    });
    return { messageId: result?.key?.id, status: 'sent' };
  }

  async editMessage(
    sessionId: string,
    to: string,
    messageId: string,
    newText: string,
  ): Promise<SendResult> {
    const jid = this.toJid(to);
    const result = await this.sendMessage(sessionId, jid, {
      edit: { remoteJid: jid, id: messageId, fromMe: true },
      text: newText,
    } as any);
    return { messageId: result?.key?.id, status: 'edited' };
  }

  async deleteMessage(
    sessionId: string,
    to: string,
    messageId: string,
    forEveryone: boolean = true,
  ): Promise<{ status: string }> {
    const jid = this.toJid(to);
    await this.sendMessage(sessionId, jid, {
      delete: { remoteJid: jid, id: messageId, fromMe: true },
    });
    return { status: 'deleted' };
  }

  async markRead(
    sessionId: string,
    to: string,
    messageIds: string[],
  ): Promise<{ status: string }> {
    const jid = this.toJid(to);
    const keys = messageIds.map((id) => ({ remoteJid: jid, id, fromMe: false }));
    await this.runSocketOperation(sessionId, (sock) => sock.readMessages(keys));
    return { status: 'read' };
  }

  // ─── Messaging: presence ────────────────────────────────────────────────

  async sendTyping(
    sessionId: string,
    to: string,
    isGroup: boolean = false,
  ): Promise<{ status: string }> {
    const jid = isGroup ? this.toGroupJid(to) : this.toJid(to);
    await this.runSocketOperation(sessionId, async (sock) => {
      await sock.sendPresenceUpdate('composing', jid);
      setTimeout(() => {
        if (this.sessions.get(sessionId) === sock && sock.ws.isOpen) {
          void sock.sendPresenceUpdate('paused', jid).catch(() => {});
        }
      }, 3000);
    });
    return { status: 'typing' };
  }

  async sendPresence(
    sessionId: string,
    to: string,
    presence: PresenceType,
  ): Promise<{ status: string }> {
    const jid = this.toJid(to);
    await this.runSocketOperation(sessionId, (sock) => sock.sendPresenceUpdate(presence, jid));
    return { status: presence };
  }

  // ─── Groups ────────────────────────────────────────────────────────────

  async createGroup(
    sessionId: string,
    name: string,
    participants: string[],
  ): Promise<{ groupId: string; name: string; participants: string[] }> {
    const sock = this.getSocket(sessionId);
    const jids = participants.map((p) => this.toJid(p));
    const result = await sock.groupCreate(name, jids);
    return { groupId: result.id, name, participants: jids };
  }

  async getGroupInfo(sessionId: string, groupId: string): Promise<GroupInfo> {
    const sock = this.getSocket(sessionId);
    const metadata = await sock.groupMetadata(this.toGroupJid(groupId));
    return metadata as unknown as GroupInfo;
  }

  async getAllGroupsParticipating(sessionId: string): Promise<GroupInfo[]> {
    const sock = this.getSocket(sessionId);
    const groups = await sock.groupFetchAllParticipating();
    return Object.values(groups) as unknown as GroupInfo[];
  }

  async updateGroupName(
    sessionId: string,
    groupId: string,
    name: string,
  ): Promise<{ success: boolean; name: string }> {
    const sock = this.getSocket(sessionId);
    await sock.groupUpdateSubject(this.toGroupJid(groupId), name);
    return { success: true, name };
  }

  async updateGroupDescription(
    sessionId: string,
    groupId: string,
    description: string,
  ): Promise<{ success: boolean; description: string }> {
    const sock = this.getSocket(sessionId);
    await sock.groupUpdateDescription(this.toGroupJid(groupId), description);
    return { success: true, description };
  }

  async updateGroupPicture(
    sessionId: string,
    groupId: string,
    imageUrl: string,
  ): Promise<{ success: boolean }> {
    const sock = this.getSocket(sessionId);
    const buffer = await safeFetch(imageUrl, { maxBytes: 5 * 1024 * 1024 }).then((r) => r.buffer());
    await sock.updateProfilePicture(this.toGroupJid(groupId), buffer);
    return { success: true };
  }

  async addParticipants(
    sessionId: string,
    groupId: string,
    participants: string[],
  ): Promise<{ success: boolean; result: unknown }> {
    const sock = this.getSocket(sessionId);
    const jids = participants.map((p) => this.toJid(p));
    const result = await sock.groupParticipantsUpdate(this.toGroupJid(groupId), jids, 'add');
    return { success: true, result };
  }

  async removeParticipants(
    sessionId: string,
    groupId: string,
    participants: string[],
  ): Promise<{ success: boolean; result: unknown }> {
    const sock = this.getSocket(sessionId);
    const jids = participants.map((p) => this.toJid(p));
    const result = await sock.groupParticipantsUpdate(this.toGroupJid(groupId), jids, 'remove');
    return { success: true, result };
  }

  async promoteParticipants(
    sessionId: string,
    groupId: string,
    participants: string[],
  ): Promise<{ success: boolean; result: unknown }> {
    const sock = this.getSocket(sessionId);
    const jids = participants.map((p) => this.toJid(p));
    const result = await sock.groupParticipantsUpdate(this.toGroupJid(groupId), jids, 'promote');
    return { success: true, result };
  }

  async demoteParticipants(
    sessionId: string,
    groupId: string,
    participants: string[],
  ): Promise<{ success: boolean; result: unknown }> {
    const sock = this.getSocket(sessionId);
    const jids = participants.map((p) => this.toJid(p));
    const result = await sock.groupParticipantsUpdate(this.toGroupJid(groupId), jids, 'demote');
    return { success: true, result };
  }

  async leaveGroup(sessionId: string, groupId: string): Promise<{ success: boolean }> {
    const sock = this.getSocket(sessionId);
    await sock.groupLeave(this.toGroupJid(groupId));
    return { success: true };
  }

  async getGroupInviteLink(
    sessionId: string,
    groupId: string,
  ): Promise<{ code: string; link: string }> {
    const sock = this.getSocket(sessionId);
    const code = await sock.groupInviteCode(this.toGroupJid(groupId));
    return { code, link: `https://chat.whatsapp.com/${code}` };
  }

  async revokeGroupInviteLink(
    sessionId: string,
    groupId: string,
  ): Promise<{ newCode: string; newLink: string }> {
    const sock = this.getSocket(sessionId);
    const newCode = await sock.groupRevokeInvite(this.toGroupJid(groupId));
    return { newCode, newLink: `https://chat.whatsapp.com/${newCode}` };
  }

  async joinGroupByInviteLink(
    sessionId: string,
    inviteCode: string,
  ): Promise<{ success: boolean; groupId: string }> {
    const sock = this.getSocket(sessionId);
    // Extract code from full URL if needed
    const code = inviteCode.includes('chat.whatsapp.com/')
      ? inviteCode.split('chat.whatsapp.com/')[1]
      : inviteCode;
    try {
      const result = await sock.groupAcceptInvite(code);
      return { success: true, groupId: result };
    } catch (err) {
      if (err instanceof HttpException) throw err;
      throw new BadRequestException('Invalid or expired invite code');
    }
  }

  async getGroupPicture(
    sessionId: string,
    groupId: string,
  ): Promise<{ groupId: string; profilePictureUrl: string | null }> {
    const sock = this.getSocket(sessionId);
    try {
      const url = await sock.profilePictureUrl(this.toGroupJid(groupId), 'image');
      return { groupId, profilePictureUrl: url };
    } catch {
      return { groupId, profilePictureUrl: null };
    }
  }

  async updateGroupSettings(
    sessionId: string,
    groupId: string,
    setting: GroupSetting,
  ): Promise<{ success: boolean; setting: GroupSetting }> {
    const sock = this.getSocket(sessionId);
    await sock.groupSettingUpdate(this.toGroupJid(groupId), setting);
    return { success: true, setting };
  }

  // ─── Contacts & profile ────────────────────────────────────────────────

  async checkNumber(sessionId: string, number: string): Promise<ContactCheckResult> {
    const sock = this.getSocket(sessionId);
    const [result] = await sock.onWhatsApp(number.replace(/[^0-9]/g, ''));
    return {
      number,
      jid: result?.jid,
      isOnWhatsApp: result?.exists === true,
      isBusiness: (result as any)?.isBusiness || false,
    };
  }

  async checkNumbers(sessionId: string, numbers: string[]): Promise<ContactCheckResult[]> {
    return Promise.all(numbers.map((n) => this.checkNumber(sessionId, n)));
  }

  async getContactProfilePicture(
    sessionId: string,
    number: string,
    highRes: boolean = false,
  ): Promise<{ jid: string; profilePictureUrl: string | null }> {
    const sock = this.getSocket(sessionId);
    const jid = this.toJid(number);
    try {
      const url = await sock.profilePictureUrl(jid, highRes ? 'image' : 'preview');
      return { jid, profilePictureUrl: url };
    } catch {
      return { jid, profilePictureUrl: null };
    }
  }

  async getContactAbout(
    sessionId: string,
    number: string,
  ): Promise<{ jid: string; about: string | null; setAt?: Date }> {
    const sock = this.getSocket(sessionId);
    const jid = this.toJid(number);
    try {
      const status = await sock.fetchStatus(jid) as any;
      return { jid, about: status?.status || null, setAt: status?.setAt };
    } catch {
      return { jid, about: null };
    }
  }

  async blockContact(
    sessionId: string,
    number: string,
  ): Promise<{ jid: string; blocked: boolean }> {
    const sock = this.getSocket(sessionId);
    const jid = this.toJid(number);
    await sock.updateBlockStatus(jid, 'block');
    return { jid, blocked: true };
  }

  async unblockContact(
    sessionId: string,
    number: string,
  ): Promise<{ jid: string; blocked: boolean }> {
    const sock = this.getSocket(sessionId);
    const jid = this.toJid(number);
    await sock.updateBlockStatus(jid, 'unblock');
    return { jid, blocked: false };
  }

  async subscribePresence(
    sessionId: string,
    number: string,
  ): Promise<{ jid: string; subscribed: boolean }> {
    const sock = this.getSocket(sessionId);
    const jid = this.toJid(number);
    await sock.presenceSubscribe(jid);
    return { jid, subscribed: true };
  }

  // ─── Own profile ───────────────────────────────────────────────────────

  async getOwnProfile(sessionId: string): Promise<ProfileInfo> {
    const sock = this.getSocket(sessionId);
    const user = sock.user;
    return {
      jid: user?.id,
      name: user?.name,
      phoneNumber: user?.id?.split(':')[0],
    };
  }

  async updateOwnName(
    sessionId: string,
    name: string,
  ): Promise<{ success: boolean; name: string }> {
    const sock = this.getSocket(sessionId);
    await sock.updateProfileName(name);
    return { success: true, name };
  }

  async updateOwnAbout(
    sessionId: string,
    about: string,
  ): Promise<{ success: boolean; about: string }> {
    const sock = this.getSocket(sessionId);
    await sock.updateProfileStatus(about);
    return { success: true, about };
  }

  async updateOwnProfilePicture(
    sessionId: string,
    imageUrl: string,
  ): Promise<{ success: boolean }> {
    const sock = this.getSocket(sessionId);
    const buffer = await safeFetch(imageUrl, { maxBytes: 5 * 1024 * 1024 }).then((r) => r.buffer());
    await sock.updateProfilePicture(sock.user!.id, buffer);
    return { success: true };
  }

  async removeOwnProfilePicture(sessionId: string): Promise<{ success: boolean }> {
    const sock = this.getSocket(sessionId);
    await sock.removeProfilePicture(sock.user!.id);
    return { success: true };
  }

  // ─── Session config ────────────────────────────────────────────────────

  async patchSessionConfig(sessionId: string, patch: Partial<SessionConfig>): Promise<{ config: SessionConfig }> {
    const sessionPath = this.resolveSessionPath(sessionId);
    const existing = this.sessionConfigs.get(sessionId) ?? SESSION_CONFIG_DEFAULTS;
    const merged: SessionConfig = { ...existing, ...patch };

    // Cross-field validation
    if (merged.random_delay_max_ms < merged.random_delay_min_ms) {
      throw new BadRequestException('random_delay_max_ms must be >= random_delay_min_ms');
    }

    // Atomic write
    const configFile = path.join(sessionPath, 'config.json');
    const tmpFile = configFile + '.tmp';
    fs.writeFileSync(tmpFile, JSON.stringify(merged), 'utf8');
    fs.renameSync(tmpFile, configFile);

    // Update in-memory map
    this.sessionConfigs.set(sessionId, merged);

    // Update sessionInfo entry with new config
    const info = this.sessionInfo.get(sessionId);
    if (info) {
      this.sessionInfo.set(sessionId, { ...info, config: merged });
    }

    // Fire webhook event
    await this.webhookService.fire('session.config_updated', sessionId, merged);

    return { config: merged };
  }
}
