// Omitting both parameters keeps existing clients' complete lists.
export function socialPage(params: URLSearchParams) {
  const digits = /^(0|[1-9][0-9]*)$/;
  for (const key of ['limit', 'offset']) {
    const values = params.getAll(key);
    if (values.length > 1 || (values.length && !digits.test(values[0]!))) return;
  }
  const limit = Number(params.get('limit') ?? (params.has('offset') ? 50 : -1));
  const offset = Number(params.get('offset') ?? 0);
  if (limit === 0 || limit > 100 || !Number.isSafeInteger(offset)) return;
  return {limit, offset};
}
