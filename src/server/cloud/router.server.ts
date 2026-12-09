import type { NextApiHandler, NextApiRequest } from 'next';
import { announcementRoutes } from './announcements.server';
import { discussionRoutes } from './discussions.server';
import { CloudError } from './errors.server';
import {
  checkCloudRoute,
  defaultCloudDeps,
  runCloudRoute,
  sendCloudError,
  type AnyCloudRoute,
  type CloudDeps,
  type HttpMethod,
} from './handler.server';
import { syncRecordRoutes } from './sync-records.server';
import { syncSettingsRoutes } from './sync-settings.server';
import { syncRoutes } from './sync.server';

/**
 * Every /api/cloud/* request lands in one Vercel function (src/pages/api/cloud/[...path].ts):
 * one usage-ledger lease pool per instance and fewer cold starts. This file only matches the
 * path; the features keep their routes in their own modules.
 */

export interface CloudRouteEntry {
  /** Relative to /api/cloud; `:name` segments become ctx.params.name. */
  path: string;
  route: AnyCloudRoute;
}

export type CloudRouteTable = readonly CloudRouteEntry[];

type Segment = { literal: string } | { param: string };

interface CompiledRoute {
  path: string;
  segments: Segment[];
  route: AnyCloudRoute;
}

function compile({ path, route }: CloudRouteEntry): CompiledRoute {
  if (!/^(\/(:?[A-Za-z0-9_-]+))+$/.test(path))
    throw new Error(`Invalid cloud route path: ${path}`);
  checkCloudRoute(route);
  const segments = path
    .slice(1)
    .split('/')
    .map((part): Segment =>
      part.startsWith(':') ? { param: part.slice(1) } : { literal: part },
    );
  const names = segments.flatMap((segment) =>
    'param' in segment ? [segment.param] : [],
  );
  if (new Set(names).size !== names.length)
    throw new Error(`Repeated parameter in ${path}`);
  return { path, segments, route };
}

function match(route: CompiledRoute, parts: readonly string[]) {
  if (route.segments.length !== parts.length) return null;
  const params: Record<string, string> = {};
  for (const [index, segment] of route.segments.entries()) {
    const part = parts[index];
    if ('literal' in segment) {
      if (segment.literal !== part) return null;
    } else {
      if (!part) return null;
      params[segment.param] = part;
    }
  }
  return params;
}

/** Literal segments beat parameters, compared from the left: /posts/new before /posts/:id. */
function bySpecificity(a: CompiledRoute, b: CompiledRoute) {
  for (let index = 0; index < a.segments.length; index += 1) {
    const literalA = 'literal' in a.segments[index];
    const literalB = 'literal' in b.segments[index];
    if (literalA !== literalB) return literalA ? -1 : 1;
  }
  return 0;
}

/** The catch-all's path segments, which Next.js has already split and decoded. */
function pathParts(req: NextApiRequest) {
  const value = req.query.path;
  return Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
}

export function createCloudRouter(
  tables: readonly CloudRouteTable[],
  { deps = defaultCloudDeps }: { deps?: () => CloudDeps } = {},
): NextApiHandler {
  const routes = tables.flat().map(compile);
  const seen = new Set<string>();
  for (const { segments, route, path } of routes) {
    const shape = segments
      .map((segment) => ('literal' in segment ? segment.literal : ':'))
      .join('/');
    for (const method of route.methods) {
      const key = `${method} ${shape}`;
      if (seen.has(key)) throw new Error(`Two cloud routes answer ${method} ${path}`);
      seen.add(key);
    }
  }

  return async function cloudRouter(req, res) {
    const current = deps();
    const parts = pathParts(req);
    const candidates = routes
      .map((route) => ({ route, params: match(route, parts) }))
      .filter(
        (
          candidate,
        ): candidate is { route: CompiledRoute; params: Record<string, string> } =>
          Boolean(candidate.params),
      )
      .sort((a, b) => bySpecificity(a.route, b.route));
    const zero = { reads: 0, writes: 0 };
    if (!candidates.length) {
      return sendCloudError(
        res,
        new CloudError('not-found', 'No such cloud route', { reason: 'no-route' }),
        current.now(),
        zero,
      );
    }
    const method = (req.method ?? '').toUpperCase() as HttpMethod;
    const chosen = candidates.find(({ route }) => route.route.methods.includes(method));
    if (!chosen) {
      const allowed = [
        ...new Set(candidates.flatMap(({ route }) => route.route.methods)),
      ];
      res.setHeader('Allow', allowed.join(', '));
      return sendCloudError(
        res,
        new CloudError('invalid-argument', 'Method not allowed', {
          reason: 'method-not-allowed',
          httpStatus: 405,
        }),
        current.now(),
        zero,
      );
    }
    return runCloudRoute(chosen.route.route, req, res, {
      deps: current,
      params: chosen.params,
      path: parts,
      pattern: chosen.route.path,
    });
  };
}

/** The /api/cloud catch-all's handler. Deps are created on the first request, not at import. */
export const cloudRouter = createCloudRouter([
  announcementRoutes,
  discussionRoutes,
  syncRoutes,
  syncRecordRoutes,
  syncSettingsRoutes,
]);
