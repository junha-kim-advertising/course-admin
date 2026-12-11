// Sign-in helper for the advertising team sites.
//
// GitHub Pages cannot keep a secret, so this small Cloudflare Worker does the one step that needs one:
// it trades the code GitHub returns after sign-in for a short-lived token, then sends the person back
// to the team site. The token can only do what the person may already do on GitHub, and only in the
// repositories where the GitHub App is installed. It expires after 8 hours and is refreshed here.
//
// Settings (Cloudflare dashboard, Worker, Settings, Variables and Secrets):
//   GITHUB_CLIENT_ID      the GitHub App's Client ID           (text)
//   GITHUB_CLIENT_SECRET  a client secret made for the App     (secret)
//   ALLOWED_ORIGIN        https://junha-kim-advertising.github.io    (text)

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = (env.ALLOWED_ORIGIN || '').replace(/\/$/, '');

    if (request.method === 'OPTIONS') return cors(new Response(null, { status: 204 }), origin);

    // 1. The site sends the person here. We send them to GitHub to approve sign-in.
    if (url.pathname === '/login') {
      const back = url.searchParams.get('return') || '';
      const nonce = url.searchParams.get('nonce') || '';
      if (!safeReturn(back, origin) || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) return text('This sign-in link is not valid.', 400);
      const state = btoa(JSON.stringify({ back: back, nonce: nonce }));
      const target = new URL('https://github.com/login/oauth/authorize');
      target.searchParams.set('client_id', env.GITHUB_CLIENT_ID);
      target.searchParams.set('redirect_uri', url.origin + '/callback');
      target.searchParams.set('state', state);
      return Response.redirect(target.toString(), 302);
    }

    // 2. GitHub sends the person back here with a one-time code. We trade it for a token.
    if (url.pathname === '/callback') {
      let state;
      try { state = JSON.parse(atob(url.searchParams.get('state') || '')); } catch (e) { return text('Sign-in could not finish. Go back to your team site and try again.', 400); }
      if (!safeReturn(state.back, origin)) return text('This sign-in link is not valid.', 400);
      const code = url.searchParams.get('code');
      if (!code) {
        console.log('Sign-in stopped on GitHub: ' + (url.searchParams.get('error') || 'no code'));
        return Response.redirect(state.back.split('#')[0] + '#signin-error=' + encodeURIComponent(url.searchParams.get('error') || 'cancelled'), 302);
      }
      const result = await exchange(env, { code: code, redirect_uri: url.origin + '/callback' });
      if (!result.access_token) {
        // Only GitHub's error code is logged and passed on, never a code or token.
        console.log('GitHub did not give a token: ' + (result.error || 'unknown') + ' ' + (result.error_description || ''));
        return Response.redirect(state.back.split('#')[0] + '#signin-error=' + encodeURIComponent(result.error || 'no_token'), 302);
      }
      const payload = btoa(JSON.stringify({
        nonce: state.nonce,
        token: result.access_token,
        refresh: result.refresh_token || '',
        expires: Date.now() + (Number(result.expires_in) || 28800) * 1000
      }));
      // The token travels in the part of the address after #, which browsers never send to any server.
      return Response.redirect(state.back.split('#')[0] + '#signin=' + encodeURIComponent(payload), 302);
    }

    // 3. The site asks for a fresh token when the old one is about to expire.
    if (url.pathname === '/refresh' && request.method === 'POST') {
      if (request.headers.get('Origin') !== origin) return text('Not allowed.', 403);
      let body = {};
      try { body = await request.json(); } catch (e) { /* empty body */ }
      if (!body.refresh) return cors(json({ error: 'missing refresh token' }, 400), origin);
      const result = await exchange(env, { grant_type: 'refresh_token', refresh_token: body.refresh });
      if (!result.access_token) {
        console.log('GitHub did not refresh the sign-in: ' + (result.error || 'unknown') + ' ' + (result.error_description || ''));
        return cors(json({ error: 'refresh failed' }, 401), origin);
      }
      return cors(json({
        token: result.access_token,
        refresh: result.refresh_token || '',
        expires: Date.now() + (Number(result.expires_in) || 28800) * 1000
      }), origin);
    }

    return text('Sign-in helper for the advertising team sites is running.', 200);
  }
};

async function exchange(env, fields) {
  const response = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'team-sites-sign-in' },
    body: JSON.stringify(Object.assign({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET }, fields))
  });
  try { return await response.json(); } catch (e) { return {}; }
}

function safeReturn(value, origin) {
  return typeof value === 'string' && !!origin && (value === origin || value.indexOf(origin + '/') === 0);
}

function cors(response, origin) {
  const headers = new Headers(response.headers);
  headers.set('Access-Control-Allow-Origin', origin);
  headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Content-Type');
  headers.set('Vary', 'Origin');
  return new Response(response.body, { status: response.status, headers: headers });
}

function json(data, status) {
  return new Response(JSON.stringify(data), { status: status || 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

function text(message, status) {
  return new Response(message, { status: status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
}
