import type { AuthContext } from '../common/context';

declare global {
  namespace Express {
    interface Request {
      /** X-Request-ID from the client when well-formed, else a new UUID. Echoed as x-request-id. */
      requestId: string;
      /** First supported language of Accept-Language (en, hi, kn, ta, te, tcy). */
      language: string;
      /** Set by `authenticate`. */
      auth?: AuthContext;
    }
  }
}

export {};
