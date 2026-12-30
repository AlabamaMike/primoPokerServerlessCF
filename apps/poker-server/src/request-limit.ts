// Count the received bytes as well as checking the advertised length.
// Rebuild the request so downstream JSON parsers and signature checks read the same bytes.
export async function boundedBody(request: Request, maxBytes = 1048576) {
  const length = request.headers.get('Content-Length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes)) return null;
  if (!request.body) return request;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (!boundedJSON(bytes)) return null;
  return new Request(request, { body: bytes });
}

// Bound collection work before schema validation. Scan UTF-8 punctuation
// without decoding large strings or building a second parsed object graph.
// A multipart upload starts with its boundary and bypasses this JSON check.
function boundedJSON(bytes: Uint8Array) {
  let i = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  while (i < bytes.length && bytes[i]! <= 32) i++;
  if (bytes[i] !== 123 && bytes[i] !== 91) return true;
  let quoted = false,
    depth = 0,
    entries = 0;
  for (; i < bytes.length; i++) {
    const c = bytes[i];
    if (quoted && c === 92) i++;
    else if (c === 34) quoted = !quoted;
    else if (!quoted) {
      if (c === 91 || c === 123) {
        depth++;
        entries++;
      } else if (c === 93 || c === 125) depth--;
      else if (c === 44) entries++;
      if (depth > 64 || entries > 4096) return false;
    }
  }
  return true;
}
