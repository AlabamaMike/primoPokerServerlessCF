// Single-statement windows apply across isolates. Only trust the Cloudflare
// connection header. Bucket keys rotate every five minutes.
export async function loginLimit(req: Request, db: D1Database, staff: boolean, now = Date.now()) {
  const interval = 300000;
  const until = (Math.floor(now / interval) + 1) * interval;
  const limit = staff ? 12 : 60;
  const key = [
    staff ? 'staff' : 'player',
    until,
    req.headers.get('CF-Connecting-IP') || 'unknown',
  ].join('/');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  const bucket = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
  const hit = await db
    .prepare(
      `INSERT INTO auth_windows VALUES(?,?,1)
    ON CONFLICT(bucket) DO UPDATE SET attempts=attempts+1 WHERE attempts<?
    RETURNING attempts`
    )
    .bind(bucket, until, limit)
    .first();
  if (hit) return;
  return Response.json(
    { success: false, error: { code: 'RATE_LIMITED', message: 'Too many sign-in attempts' } },
    {
      status: 429,
      headers: {
        'Cache-Control': 'private, no-store',
        'Retry-After': String(Math.ceil((until - now) / 1000)),
        ...(staff
          ? {}
          : { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Retry-After' }),
      },
    }
  );
}
