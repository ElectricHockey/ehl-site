const EA_MATCHES_PATH = '/api/nhl/clubs/matches';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!/^[a-f0-9]{64}$/.test(env.RELAY_KEY || '') ||
        request.method !== 'GET' ||
        url.pathname !== `/${env.RELAY_KEY}${EA_MATCHES_PATH}`) {
      return new Response('Not found', { status: 404 });
    }

    const clubIds = url.searchParams.get('clubIds') || '';
    const platform = url.searchParams.get('platform') || '';
    const matchType = url.searchParams.get('matchType') || '';
    if (!/^\d+(,\d+)*$/.test(clubIds) || clubIds.length > 200 ||
        !/^[a-zA-Z0-9_-]{1,40}$/.test(platform) ||
        !/^[a-zA-Z0-9_-]{1,40}$/.test(matchType)) {
      return new Response('Invalid match request', { status: 400 });
    }

    const upstream = new URL(`https://proclubs.ea.com${EA_MATCHES_PATH}`);
    upstream.searchParams.set('matchType', matchType);
    upstream.searchParams.set('platform', platform);
    upstream.searchParams.set('clubIds', clubIds);
    try {
      const response = await fetch(upstream, {
        redirect: 'manual',
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) {
        return new Response(`EA returned HTTP ${response.status}`, { status: 502 });
      }
      return new Response(response.body, {
        headers: {
          'Content-Type': response.headers.get('Content-Type') || 'application/json',
          'Cache-Control': 'no-store',
        },
      });
    } catch (error) {
      console.error('EA relay request failed:', error);
      return new Response('EA request failed', { status: 502 });
    }
  },
};
