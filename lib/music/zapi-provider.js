import { randomUUID } from 'node:crypto';

export class MusicProviderError extends Error {
  constructor(code, status = 502, details = {}) {
    super(code); this.name = 'MusicProviderError'; this.code = code;
    this.status = status; this.details = details;
  }
}

const positive = n => Number.isSafeInteger(Number(n)) && Number(n) > 0;
const text = value => typeof value === 'string' ? value.normalize('NFC').trim() : '';
const formatSet = new Set(['progressive', 'hls', 'auto']);

// Only identifiers and public source permalinks are accepted, never arbitrary fetch URLs.
export function soundcloudReference(value) {
  const input = String(value ?? '').trim();
  if (/^[1-9]\d{0,18}$/.test(input)) return input;
  let url; try { url = new URL(input); } catch { throw new MusicProviderError('invalid_track', 400); }
  if (url.protocol !== 'https:' || !['soundcloud.com', 'www.soundcloud.com'].includes(url.hostname) ||
      url.username || url.password || url.port || !/^\/[^/]+\/[^/]+\/?$/.test(url.pathname) || url.search || url.hash) {
    throw new MusicProviderError('invalid_track', 400);
  }
  return url.href;
}

export function trustedAudioUrl(value) {
  let url; try { url = new URL(value); } catch { throw new MusicProviderError('invalid_audio_response'); }
  const allowed = url.hostname.endsWith('.sndcdn.com') || url.hostname === 'playback.media-streaming.soundcloud.cloud';
  if (url.protocol !== 'https:' || !allowed || url.username || url.password || url.port) {
    throw new MusicProviderError('untrusted_audio_host');
  }
  return url;
}

// A signed deadline is an upper bound, not evidence that a URL stays usable until then.
export function audioDeadline(value) {
  const url = trustedAudioUrl(value), times = [];
  for (const key of ['expires', 'Expires']) {
    const raw = url.searchParams.get(key);
    if (raw && /^\d{9,13}$/.test(raw)) times.push(Number(raw) * (raw.length <= 10 ? 1000 : 1));
  }
  const policy = url.searchParams.get('Policy');
  if (policy) {
    try {
      const source = policy.replaceAll('-', '+').replaceAll('_', '=').replaceAll('~', '/');
      const parsed = JSON.parse(Buffer.from(source, 'base64').toString('utf8'));
      for (const row of parsed.Statement ?? []) {
        const epoch = row?.Condition?.DateLessThan?.['AWS:EpochTime'];
        if (positive(epoch)) times.push(Number(epoch) * 1000);
      }
    } catch { /* Unknown/malformed signatures must never create an invented cache lifetime. */ }
  }
  return times.length ? Math.min(...times) : null;
}

export function normalizeTrack(raw) {
  if (!raw || !/^[1-9]\d{0,18}$/.test(String(raw.trackId)) || !text(raw.title)) {
    throw new MusicProviderError('invalid_track_response');
  }
  const artist = typeof raw.artist === 'object' ? text(raw.artist?.name) : text(raw.artist);
  const durationMs = Number(raw.durationMs), fullDurationMs = Number(raw.fullDurationMs ?? durationMs);
  if (!Number.isFinite(durationMs) || durationMs <= 0 || !Number.isFinite(fullDurationMs) || fullDurationMs <= 0) {
    throw new MusicProviderError('invalid_track_response');
  }
  return {
    provider: 'zapi-soundcloud', externalId: String(raw.trackId), title: text(raw.title), artist,
    image: text(raw.image) || null, sourceUrl: soundcloudReference(raw.url),
    genre: text(raw.genre) || null, language: null, durationMs, fullDurationMs,
    previewOnly: fullDurationMs > durationMs + 2000,
    licence: text(raw.license) || null,
    streamable: typeof raw.streamable === 'boolean' ? raw.streamable : null,
    hasProgressive: typeof raw.hasProgressive === 'boolean' ? raw.hasProgressive : null,
    hasHls: typeof raw.hasHls === 'boolean' ? raw.hasHls : null,
    releasedAt: Number.isFinite(Date.parse(raw.releaseDate)) ? new Date(raw.releaseDate).toISOString() : null,
    attribution: { source: 'SoundCloud', creator: artist, url: soundcloudReference(raw.url) },
  };
}

export class ZapiProvider {
  #key; #fetch; #ledger; #now; #pending = new Map(); #leases = new Map();
  constructor({ apiKey = process.env.ZPI_API_KEY, fetchImpl = globalThis.fetch, ledger,
    now = Date.now, timeoutMs = 20_000 } = {}) {
    if (!/^zpi_[A-Za-z0-9_-]{12,}$/.test(apiKey ?? '')) throw new MusicProviderError('provider_unconfigured', 503);
    if (!ledger?.reserve || !ledger?.settle) throw new MusicProviderError('credit_ledger_required', 503);
    this.#key = apiKey; this.#fetch = fetchImpl; this.#ledger = ledger; this.#now = now;
    this.timeoutMs = timeoutMs; this.id = 'zapi-soundcloud';
  }
  async #request(operation, params = {}) {
    const account = operation === 'usage';
    if (!['search', 'track', 'download', 'usage'].includes(operation)) throw new MusicProviderError('unsupported_operation', 400);
    const ticket = account ? null : await this.#ledger.reserve({ id: randomUUID(), provider: this.id, operation, expectedCost: 1 });
    const url = new URL(account ? 'https://api.zapi.ink/v1/usage' : `https://api.zapi.ink/v1/music:soundcloud/${operation}`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    let response, body, transportError = false;
    try {
      response = await this.#fetch(url, { headers: { 'x-api-key': this.#key, Accept: 'application/json' },
        redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs) });
      // Do not log raw upstream bodies: they may contain signed URLs, source data or diagnostics.
      const length = Number(response.headers.get('content-length'));
      if (length > 2_000_000) throw new MusicProviderError('provider_response_too_large');
      const reader = response.body?.getReader();
      if (reader) {
        let size = 0; const parts = [];
        try {
          for (;;) { const { value, done } = await reader.read(); if (done) break;
            size += value.byteLength; if (size > 2_000_000) { await reader.cancel(); throw new MusicProviderError('provider_response_too_large'); }
            parts.push(value);
          }
        } finally { reader.releaseLock(); }
        try { body = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { throw new MusicProviderError('invalid_provider_json'); }
      } else { throw new MusicProviderError('invalid_provider_json'); }
    } catch (error) {
      transportError = !response;
      if (error instanceof MusicProviderError) throw error;
      throw new MusicProviderError(transportError ? 'provider_transport_uncertain' : 'provider_read_failed', 503);
    } finally {
      if (ticket) {
        const header = response?.headers.get('X-Zap-Cost');
        const known = header !== null && header !== undefined && /^\d+$/.test(header);
        await this.#ledger.settle(ticket, { httpStatus: response?.status ?? null,
          cost: known ? Number(header) : response?.status >= 500 ? 0 : 1,
          uncertain: !known && !(response?.status >= 500), transportError,
          requestId: response?.headers.get('X-Request-Id') ?? null });
      }
    }
    if (!response.ok) {
      const retry = Number(response.headers.get('retry-after'));
      const available = String(body?.content?.context?.available ?? '');
      const unsupported = operation === 'download' && response.status === 404 && /hls\//.test(available) && params.format === 'progressive';
      throw new MusicProviderError(unsupported ? 'native_format_unavailable' : response.status === 429 ? 'provider_rate_limited' :
        [404,410].includes(response.status) ? 'track_unavailable' : 'provider_request_failed', response.status === 429 ? 429 : 502,
      { retryAfterSeconds: Number.isFinite(retry) && retry > 0 ? Math.min(retry, 3600) : null });
    }
    const data = body?.data ?? body?.content;
    if (data === null || typeof data !== 'object') throw new MusicProviderError('invalid_provider_response');
    return data;
  }
  #once(key, run) {
    if (this.#pending.has(key)) return this.#pending.get(key);
    const pending = run().finally(() => this.#pending.delete(key));
    this.#pending.set(key, pending); return pending;
  }
  search(query, { page = 1, limit = 20 } = {}) {
    const q = text(query).replace(/\s+/g, ' ');
    if (q.length < 2 || q.length > 100 || /[\u0000-\u001f]/.test(q) || !positive(page) || Number(page) > 100 || !positive(limit) || Number(limit) > 50) {
      throw new MusicProviderError('invalid_search', 400);
    }
    return this.#once(`search:${q.toLowerCase()}:${page}:${limit}`, async () => {
      const data = await this.#request('search', { q, page, limit });
      if (!Array.isArray(data.items)) throw new MusicProviderError('invalid_search_response');
      const unique = new Map();
      for (const item of data.items) { const track = normalizeTrack(item); unique.set(track.externalId, track); }
      return { items: [...unique.values()], page: Number(page), hasMore: data.hasMore === true };
    });
  }
  metadata(reference) {
    const url = soundcloudReference(reference);
    return this.#once(`track:${url}`, async () => normalizeTrack(await this.#request('track', { url })));
  }
  async audio(reference, { format = 'progressive', maxCacheSeconds = 0, metadata = null } = {}) {
    const url = soundcloudReference(reference);
    if (!formatSet.has(format) || !Number.isFinite(maxCacheSeconds) || maxCacheSeconds < 0) throw new MusicProviderError('invalid_audio_request', 400);
    if (metadata?.previewOnly || metadata?.streamable === false) throw new MusicProviderError('track_unavailable', 410);
    if (format === 'progressive' && metadata?.hasProgressive === false) throw new MusicProviderError('native_format_unavailable', 415);
    const key = `${url}:${format}`, cached = this.#leases.get(key);
    // Permissions are evaluated on every use; changing policy to zero immediately disables reuse.
    if (maxCacheSeconds > 0 && cached && cached.until > this.#now() && cached.created + maxCacheSeconds * 1000 > this.#now()) return cached.value;
    if (cached) this.#leases.delete(key);
    return this.#once(`audio:${key}`, async () => {
      const data = await this.#request('download', { url, format });
      const audioUrl = trustedAudioUrl(data.audioUrl).href, expiresAt = audioDeadline(audioUrl), now = this.#now();
      if (expiresAt !== null && expiresAt <= now + 15_000) throw new MusicProviderError('audio_link_expired', 410);
      if (!['progressive','hls'].includes(data.format) || (format !== 'auto' && format !== data.format)) throw new MusicProviderError('native_format_unavailable', 415);
      const value = { provider: this.id, audioUrl, format: data.format, mimeType: text(data.mimeType), expiresAt,
        durationMs: Number(data.durationMs), obtainedAt: now };
      const until = expiresAt === null ? now : Math.min(expiresAt - 15_000, now + maxCacheSeconds * 1000);
      if (maxCacheSeconds > 0 && until > now) {
        if (this.#leases.size >= 128) this.#leases.delete(this.#leases.keys().next().value);
        this.#leases.set(key, { value, created: now, until });
      }
      return value;
    });
  }
  usage() { return this.#request('usage'); }
  clearSessionCache() { this.#leases.clear(); }
}

export class MusicProviderRegistry {
  #providers = new Map();
  register(provider) {
    if (!provider?.id || this.#providers.has(provider.id) || !['search','metadata','audio'].every(k => typeof provider[k] === 'function')) {
      throw new MusicProviderError('invalid_provider', 500);
    }
    this.#providers.set(provider.id, provider); return this;
  }
  get(id) { const provider = this.#providers.get(id); if (!provider) throw new MusicProviderError('unknown_provider', 400); return provider; }
}
