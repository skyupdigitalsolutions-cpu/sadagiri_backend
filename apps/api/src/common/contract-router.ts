import { Router, type RequestHandler } from 'express';
import { ENDPOINTS, type EndpointSpec, type HttpMethod } from '@fc/contracts/endpoints';
import { authenticate, authorize, optionalAuthenticate } from './middleware/auth';
import { idempotency } from './middleware/idempotency';

export interface MountedEndpoint {
  method: HttpMethod;
  path: string;
}

const key = (method: string, path: string) => `${method.toUpperCase()} ${path}`;
const SPECS = new Map<string, EndpointSpec>(ENDPOINTS.map((e) => [key(e.method, e.path), e]));

/**
 * Access from the registry: public only → no auth; public plus other entries → optional auth (anonymous
 * allowed, a token if sent must be valid); otherwise authenticate and check the role.
 */
function guardsFor(spec: EndpointSpec): RequestHandler[] {
  if (!spec.access.includes('public')) return [authenticate, authorize(spec.access)];
  return spec.access.length > 1 ? [optionalAuthenticate] : [];
}

/**
 * The only way to add a route under /api/v1. Each route must exist in packages/contracts/src/endpoints.ts
 * (same method and path), or the app refuses to start. Authentication and the role check come from the
 * registry's `access`, so they cannot be forgotten or drift from the contract.
 * Endpoints marked `idempotent` get the Idempotency-Key middleware after authentication.
 */
export class ContractRouter {
  readonly router = Router();
  private readonly mounted: MountedEndpoint[] = [];

  route(method: HttpMethod, path: string, ...handlers: RequestHandler[]): this {
    const spec = SPECS.get(key(method, path));
    if (!spec) throw new Error(`${key(method, path)} is not in packages/contracts/src/endpoints.ts`);
    if (this.mounted.some((m) => key(m.method, m.path) === key(method, path))) throw new Error(`${key(method, path)} is mounted twice`);

    const verb = method.toLowerCase() as Lowercase<HttpMethod>;
    this.router[verb](path, ...guardsFor(spec), ...(spec.idempotent ? [idempotency] : []), ...handlers);
    this.mounted.push({ method, path });
    return this;
  }

  get(path: string, ...h: RequestHandler[]) {
    return this.route('GET', path, ...h);
  }
  post(path: string, ...h: RequestHandler[]) {
    return this.route('POST', path, ...h);
  }
  put(path: string, ...h: RequestHandler[]) {
    return this.route('PUT', path, ...h);
  }
  patch(path: string, ...h: RequestHandler[]) {
    return this.route('PATCH', path, ...h);
  }
  delete(path: string, ...h: RequestHandler[]) {
    return this.route('DELETE', path, ...h);
  }

  endpoints(): readonly MountedEndpoint[] {
    return this.mounted;
  }
}
