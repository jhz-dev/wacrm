import { describe, expect, it } from 'vitest';
import {
  isSameOriginRequest,
  normalizeOrigin,
  requestPublicOrigin,
} from './same-origin';

function requestWithHeaders(
  url: string,
  headers: Record<string, string>
): Request {
  return new Request(url, { method: 'POST', headers });
}

describe('same-origin CSRF helper', () => {
  it('normalizes valid http(s) origins only', () => {
    expect(normalizeOrigin('https://admin.chatteo.co/path?x=1')).toBe(
      'https://admin.chatteo.co'
    );
    expect(normalizeOrigin('http://localhost:3002/login')).toBe(
      'http://localhost:3002'
    );
    expect(normalizeOrigin('javascript:alert(1)')).toBeNull();
    expect(normalizeOrigin('not a url')).toBeNull();
    expect(normalizeOrigin(null)).toBeNull();
  });

  it('accepts matching Origin header', () => {
    const req = requestWithHeaders(
      'https://admin.chatteo.co/api/flags/update',
      {
        origin: 'https://admin.chatteo.co',
      }
    );
    expect(isSameOriginRequest(req)).toBe(true);
  });

  it('rejects mismatched or null Origin even with a same-origin Referer', () => {
    const cross = requestWithHeaders(
      'https://admin.chatteo.co/api/flags/update',
      {
        origin: 'https://evil.example',
        referer: 'https://admin.chatteo.co/flags',
      }
    );
    expect(isSameOriginRequest(cross)).toBe(false);

    const nullOrigin = requestWithHeaders(
      'https://admin.chatteo.co/api/flags/update',
      {
        origin: 'null',
        referer: 'https://admin.chatteo.co/flags',
      }
    );
    expect(isSameOriginRequest(nullOrigin)).toBe(false);
  });

  it('falls back to Referer origin when Origin is absent', () => {
    const req = requestWithHeaders('https://admin.chatteo.co/api/admins/add', {
      referer: 'https://admin.chatteo.co/admins?notice=admin_added',
    });
    expect(isSameOriginRequest(req)).toBe(true);
  });

  it('fails closed when neither Origin nor Referer is present', () => {
    const req = requestWithHeaders(
      'https://admin.chatteo.co/api/flags/update',
      {}
    );
    expect(isSameOriginRequest(req)).toBe(false);
  });

  it('accepts explicitly allowed origins such as NEXT_PUBLIC_ADMIN_URL', () => {
    const req = requestWithHeaders('http://localhost:3002/api/flags/update', {
      origin: 'https://admin.chatteo.co',
    });
    expect(isSameOriginRequest(req)).toBe(false);
    expect(
      isSameOriginRequest(req, {
        allowedOrigins: ['https://admin.chatteo.co', null],
      })
    ).toBe(true);
  });

  it('rejects non-http origins', () => {
    const req = requestWithHeaders(
      'https://admin.chatteo.co/api/flags/update',
      {
        origin: 'file://',
      }
    );
    expect(isSameOriginRequest(req)).toBe(false);
  });

  it('resolves the public origin from canonical env, then proxy headers, not the internal bind URL', () => {
    const internal = new Request(
      'http://0.0.0.0:10000/api/auth/logout',
      {
        method: 'POST',
        headers: {
          host: '0.0.0.0:10000',
          'x-forwarded-host': 'admin.chatteo.co',
          'x-forwarded-proto': 'https',
        },
      }
    );
    expect(requestPublicOrigin(internal)).toBe('https://admin.chatteo.co');
    expect(
      requestPublicOrigin(internal, {
        canonicalOrigin: 'https://admin.chatteo.co/',
      })
    ).toBe('https://admin.chatteo.co');
    expect(
      isSameOriginRequest(internal, {
        allowedOrigins: ['https://admin.chatteo.co'],
      })
    ).toBe(false);
    const withOrigin = requestWithHeaders(
      'http://0.0.0.0:10000/api/flags/update',
      {
        host: '0.0.0.0:10000',
        'x-forwarded-host': 'admin.chatteo.co',
        'x-forwarded-proto': 'https',
        origin: 'https://admin.chatteo.co',
      }
    );
    expect(isSameOriginRequest(withOrigin)).toBe(true);
  });
});
