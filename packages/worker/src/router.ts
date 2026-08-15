import type { Env } from './env.js';

export type RouteHandler = (
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  params: Record<string, string>,
) => Promise<Response> | Response;

interface CompiledRoute {
  method: string;
  regex: RegExp;
  keys: string[];
  handler: RouteHandler;
}

function compilePattern(path: string): { regex: RegExp; keys: string[] } {
  const keys: string[] = [];
  const segments = path
    .split('/')
    .map((segment) => {
      if (segment.startsWith('*')) {
        keys.push(segment.slice(1));
        return '(.*)';
      }
      if (segment.startsWith(':')) {
        keys.push(segment.slice(1));
        return '([^/]+)';
      }
      return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { regex: new RegExp(`^${segments}$`), keys };
}

/** 小規模なpathベースルーター。itty-router等の外部依存を避け、必要な機能に絞って自前実装する。 */
export class Router {
  private readonly routes: CompiledRoute[] = [];

  private register(method: string, path: string, handler: RouteHandler): this {
    const { regex, keys } = compilePattern(path);
    this.routes.push({ method, regex, keys, handler });
    return this;
  }

  get(path: string, handler: RouteHandler): this {
    return this.register('GET', path, handler);
  }

  post(path: string, handler: RouteHandler): this {
    return this.register('POST', path, handler);
  }

  put(path: string, handler: RouteHandler): this {
    return this.register('PUT', path, handler);
  }

  delete(path: string, handler: RouteHandler): this {
    return this.register('DELETE', path, handler);
  }

  patch(path: string, handler: RouteHandler): this {
    return this.register('PATCH', path, handler);
  }

  async handle(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    for (const route of this.routes) {
      if (route.method !== request.method) continue;
      const match = route.regex.exec(url.pathname);
      if (!match) continue;
      const params: Record<string, string> = {};
      try {
        route.keys.forEach((key, i) => {
          params[key] = decodeURIComponent(match[i + 1] ?? '');
        });
      } catch {
        // 不正なパーセントエンコーディング（例: 単独の "%"）はdecodeURIComponentが
        // URIErrorを投げる。ハンドラに渡さず400として扱う。
        return new Response(JSON.stringify({ error: 'malformed path' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
        });
      }
      return route.handler(request, env, ctx, params);
    }
    return new Response('not found', { status: 404 });
  }
}
