import type { NextApiRequest, NextApiResponse } from 'next';
import { addRequestMeta } from 'next/dist/server/request-meta';
import { normalizeCdnUrl } from 'next/dist/server/server-utils';

/**
 * Plain stand-ins for Next's API request and response, for testing /api/cloud routes without a
 * server. The response sends its headers on end() through writeHead, as Node's does.
 */

export interface FakeRequestInit {
  method?: string;
  /** Path after /api/cloud as the client sent it, query string included. */
  path?: string;
  headers?: Record<string, string>;
  body?: unknown;
  ip?: string;
}

function decodeSegment(segment: string) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * A request as Next hands it to the /api/cloud catch-all: the URL as received is kept in the
 * request meta (initURL), then Next's own normalisation drops its internal query keys from
 * req.url, and the path arrives split and decoded in req.query.path.
 */
export function fakeRequest({
  method = 'GET',
  path = '/',
  headers = {},
  body,
  ip = '203.0.113.7',
}: FakeRequestInit = {}) {
  const url = `/api/cloud${path}`;
  // Next resolves dot segments and decodes each segment of the catch-all.
  const { pathname } = new URL(url, 'http://localhost');
  const segments = pathname.startsWith('/api/cloud/')
    ? pathname.slice('/api/cloud/'.length).split('/').filter(Boolean).map(decodeSegment)
    : [];
  const request = {
    method,
    url,
    headers: Object.fromEntries(
      Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]),
    ),
    query: { path: segments },
    body,
    socket: { remoteAddress: ip },
  } as unknown as NextApiRequest;
  addRequestMeta(request, 'initURL', `http://localhost:3000${url}`);
  normalizeCdnUrl(request, ['path']);
  return request;
}

export interface FakeResponse {
  statusCode: number;
  body: unknown;
  headersSent: boolean;
  writableEnded: boolean;
  /** Lowercase header names, as sent. */
  headers: Record<string, unknown>;
}

export function fakeResponse() {
  const headers = new Map<string, unknown>();
  const state: FakeResponse = {
    statusCode: 200,
    body: undefined,
    headersSent: false,
    writableEnded: false,
    headers: {},
  };
  const res = {
    get statusCode() {
      return state.statusCode;
    },
    set statusCode(value: number) {
      state.statusCode = value;
    },
    get headersSent() {
      return state.headersSent;
    },
    get writableEnded() {
      return state.writableEnded;
    },
    setHeader(name: string, value: unknown) {
      if (state.headersSent)
        throw new Error(`Cannot set ${name} after the headers were sent`);
      headers.set(name.toLowerCase(), value);
      return res;
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase());
    },
    removeHeader(name: string) {
      headers.delete(name.toLowerCase());
    },
    writeHead(status: number) {
      state.statusCode = status;
      state.headersSent = true;
      state.headers = Object.fromEntries(headers);
      return res;
    },
    status(code: number) {
      state.statusCode = code;
      return res;
    },
    json(body: unknown) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      state.body = body;
      return res.end();
    },
    /** A body sent as text; JSON text reads back as what res.json() would have recorded. */
    send(body: unknown) {
      const json = String(headers.get('content-type') ?? '').startsWith(
        'application/json',
      );
      state.body = json && typeof body === 'string' ? JSON.parse(body) : body;
      return res.end();
    },
    end() {
      if (!state.headersSent) res.writeHead(state.statusCode);
      state.writableEnded = true;
      return res;
    },
  };
  return { res: res as unknown as NextApiResponse, sent: state };
}
