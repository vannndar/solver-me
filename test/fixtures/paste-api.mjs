
export const room = '12345678-1234-4123-9123-123456789abc';
export const note = '12345678-1234-4123-9123-123456789abd';
export const capability = 'M'.repeat(43);
export const origin = 'https://solver.example';
export const env = {
  SUPABASE_URL: 'https://test-project.supabase.co',
  SUPABASE_SECRET_KEY: 'sb_secret_test_only',
  PASTE_PAIRING_SECRET: 'test-pepper-0123456789-abcdefghijklmnopqrstuvwxyz',
};
export function request(method, suffix = '', body, extras) {
  return new Request(origin + '/api/paste' + suffix, { method,
    headers: { 'x-paste-room': room, 'x-paste-capability': capability, 'idempotency-key': note, ...extras },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
export function member(fetchImpl, shape = {}) {
  return async (url, init) => {
    if (url.pathname === '/rest/v1/rpc/paste_room_action') return Response.json({
      roomId: room, expiresAt: new Date(Date.now() + 40_000).toISOString(), owner: false, ...shape,
    });
    return fetchImpl(url, init);
  };
}
