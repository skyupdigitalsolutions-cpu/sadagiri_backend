import { isIP } from 'node:net';
import type { RequestHandler } from 'express';

/**
 * Takes `req.ip` from one header that the platform's edge proxy sets on every request (CLIENT_IP_HEADER, e.g.
 * `x-real-ip` on Railway). Rate limits, audit records and sessions all read `req.ip`, so they see the real
 * client. This is only safe on a platform that replaces the header: a value a client sends itself never gets
 * through, because the edge overwrites it. Anything that isn't exactly one IP address is ignored, and the
 * connection address is used instead.
 */
export function clientIpFromHeader(header: string): RequestHandler {
  return (req, _res, next) => {
    const raw = req.headers[header];
    const value = (Array.isArray(raw) ? raw[0] : raw)?.trim();
    if (value && isIP(value)) {
      // Express defines `ip` as a getter on the request prototype; an own property on this request wins.
      Object.defineProperty(req, 'ip', { value, configurable: true, enumerable: true });
    }
    next();
  };
}
