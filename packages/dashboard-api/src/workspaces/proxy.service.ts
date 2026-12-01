import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import * as http from 'http';
import * as https from 'https';
import { IncomingMessage, ServerResponse } from 'http';
import { Request, Response } from 'express';
import { WorkspacesService } from './workspaces.service';
import { proxyPermission, proxySessionId } from '../lib/proxy-permissions';
import { hasPermission, PermissionScope, WILDCARD_PERMISSION } from '../lib/permissions';

const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

const STRIP_REQUEST_HEADERS = new Set([
  'authorization',
  'cookie',
  'x-forwarded-for',
  // Never let a client override the WA-server token we inject below.
  'x-api-token',
]);

const STRIP_RESPONSE_HEADERS = new Set([
  'authorization',
  'www-authenticate',
  'set-cookie',
  'x-api-token',
]);

function timeoutMs(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new Error(`${name} must be a positive integer in milliseconds (max 2147483647)`);
  }
  return value;
}

@Injectable()
export class ProxyService {
  private readonly logger = new Logger(ProxyService.name);

  private readonly connectTimeoutMs = timeoutMs('WA_PROXY_CONNECT_TIMEOUT_MS', 10_000);
  private readonly responseTimeoutMs = timeoutMs('WA_PROXY_RESPONSE_TIMEOUT_MS', 60_000);
  private readonly readTimeoutMs = timeoutMs('WA_PROXY_READ_TIMEOUT_MS', 30_000);

  constructor(private readonly workspacesService: WorkspacesService) {}

  async proxy(
    userId: string,
    workspaceId: string,
    wildcardPath: string,
    req: Request,
    res: Response,
    apiKeyPermissions?: (PermissionScope | typeof WILDCARD_PERMISSION)[],
    sessionScope?: string | null,
  ): Promise<void> {
    const method = req.method.toUpperCase();

    if (!ALLOWED_METHODS.has(method)) {
      throw new HttpException('Method Not Allowed', HttpStatus.METHOD_NOT_ALLOWED);
    }

    // Decode and validate path — reject traversal attempts
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(wildcardPath);
    } catch {
      throw new BadRequestException('Invalid path encoding');
    }

    if (decodedPath.includes('..')) {
      throw new BadRequestException('Path traversal not allowed');
    }

    // API key scope enforcement: JWT users (apiKeyPermissions undefined) bypass.
    if (apiKeyPermissions !== undefined) {
      const required = proxyPermission(method, decodedPath);
      if (required === null) {
        throw new ForbiddenException('API key cannot access this proxy path');
      }
      if (!hasPermission(apiKeyPermissions, required)) {
        throw new ForbiddenException(`API key missing required permission: ${required}`);
      }

      // Session scope: a key bound to one session may only touch that session's
      // routes. Null scope = workspace-wide (no restriction).
      if (sessionScope) {
        const pathSessionId = proxySessionId(decodedPath);
        if (pathSessionId === null) {
          throw new ForbiddenException('Session-scoped API key cannot access this route');
        }
        if (pathSessionId !== sessionScope) {
          throw new ForbiddenException('API key is scoped to a different session');
        }
      }
    }

    let waServerUrl: string;
    let token: string;

    try {
      const result = await this.workspacesService.getDecryptedToken(
        userId,
        workspaceId,
      );
      waServerUrl = result.waServerUrl;
      token = result.token;
    } catch (err) {
      if (
        err instanceof Error &&
        err.message === 'GCM_AUTH_TAG_MISMATCH'
      ) {
        throw new BadGatewayException({ error: 'WA_SERVER_TOKEN_INVALID' });
      }
      throw err;
    }

    const base = waServerUrl.replace(/\/$/, '');
    const queryString = req.url.includes('?')
      ? req.url.substring(req.url.indexOf('?'))
      : '';
    const targetPath = `/${decodedPath}${queryString}`;
    const targetUrl = `${base}${targetPath}`;

    const parsedUrl = new URL(targetUrl);
    const isHttps = parsedUrl.protocol === 'https:';
    const transport = isHttps ? https : http;

    const outHeaders: Record<string, string> = {
      'x-api-token': token,
    };

    // Forward headers from browser, excluding stripped ones
    for (const [key, value] of Object.entries(req.headers)) {
      const lower = key.toLowerCase();
      if (STRIP_REQUEST_HEADERS.has(lower)) continue;
      if (lower === 'host') continue;
      if (value === undefined) continue;
      outHeaders[lower] = Array.isArray(value) ? value.join(', ') : value;
    }

    const requestBody = method !== 'GET' && method !== 'DELETE'
      ? (req as Request & { rawBody?: Buffer }).rawBody
      : undefined;
    delete outHeaders['transfer-encoding'];
    delete outHeaders['content-length'];
    if (requestBody) outHeaders['content-length'] = String(requestBody.length);

    await new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout>;
      let upstream: IncomingMessage | undefined;
      let settled = false;

      const finish = (action: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        res.removeListener('close', onClientClose);
        action();
        resolve();
      };
      const fail = (status: HttpStatus, error: string) => {
        finish(() => {
          upstream?.destroy();
          proxyReq.destroy();
          if (res.destroyed) return;
          if (res.headersSent) {
            res.destroy();
          } else {
            res.status(status).json({ error });
          }
        });
      };
      const onClientClose = () => finish(() => {
        upstream?.destroy();
        proxyReq.destroy();
      });

      const proxyReq = transport.request({
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (isHttps ? 443 : 80),
        path: parsedUrl.pathname + parsedUrl.search,
        method,
        headers: outHeaders,
      }, (proxyRes) => {
        if (settled) {
          proxyRes.destroy();
          return;
        }
        upstream = proxyRes;
        clearTimeout(timer);
        timer = setTimeout(
          () => fail(HttpStatus.GATEWAY_TIMEOUT, 'WA_SERVER_TIMEOUT'),
          this.readTimeoutMs,
        );

        const forwardHeaders: Record<string, string | string[]> = {};
        for (const [key, value] of Object.entries(proxyRes.headers)) {
          if (STRIP_RESPONSE_HEADERS.has(key.toLowerCase())) continue;
          if (value !== undefined) forwardHeaders[key] = value;
        }

        proxyRes.on('error', (err) => {
          if (!settled) this.logger.error('Proxy response error', err.message);
          fail(HttpStatus.BAD_GATEWAY, 'WA_SERVER_UNREACHABLE');
        });
        proxyRes.on('end', () => finish(() => res.end()));
        res.writeHead(proxyRes.statusCode ?? 200, forwardHeaders);
        proxyRes.pipe(res, { end: false });
      });

      timer = setTimeout(
        () => fail(HttpStatus.BAD_GATEWAY, 'WA_SERVER_UNREACHABLE'),
        this.connectTimeoutMs,
      );
      proxyReq.on('socket', (socket) => {
        const onConnected = () => {
          if (settled) return;
          clearTimeout(timer);
          timer = setTimeout(
            () => fail(HttpStatus.GATEWAY_TIMEOUT, 'WA_SERVER_TIMEOUT'),
            this.responseTimeoutMs,
          );
        };
        // An already assigned, reused socket has completed TCP and TLS setup.
        if (proxyReq.reusedSocket) onConnected();
        else socket.once(isHttps ? 'secureConnect' : 'connect', onConnected);
      });
      proxyReq.on('error', (err) => {
        if (!settled) this.logger.error('Proxy request error', err.message);
        fail(HttpStatus.BAD_GATEWAY, 'WA_SERVER_UNREACHABLE');
      });
      res.once('close', onClientClose);
      if (res.destroyed) onClientClose();
      else proxyReq.end(requestBody);
    });
  }
}
