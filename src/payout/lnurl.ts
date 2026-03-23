/**
 * Resolve a lightning address (user@domain) or LNURL to a bolt11 invoice
 * for the requested amount.
 */
export async function resolveInvoice(lightningAddress: string, amountSats: number): Promise<string> {
  const callback = await fetchLnurlPayMetadata(lightningAddress);
  const amountMsats = amountSats * 1000;

  if (amountMsats < callback.minSendable || amountMsats > callback.maxSendable) {
    throw new Error(
      `Amount ${amountSats} sats (${amountMsats} msats) is outside the allowed range ` +
      `[${callback.minSendable / 1000}–${callback.maxSendable / 1000} sats] for ${lightningAddress}`
    );
  }

  const url = new URL(callback.callback);
  url.searchParams.set('amount', String(amountMsats));

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`LNURL callback failed: ${res.status}`);

  const data = await res.json();
  if (data.status === 'ERROR') throw new Error(`LNURL error: ${data.reason}`);
  if (!data.pr) throw new Error('LNURL callback did not return a bolt11 invoice');

  return data.pr as string;
}

/**
 * Resolve a lightning address to the recipient's nostr pubkey (hex),
 * using the `nostrPubkey` field in the LNURL-pay metadata (NIP-57).
 * Returns null if the endpoint doesn't advertise one.
 */
export async function resolveNostrPubkey(lightningAddress: string): Promise<string | null> {
  try {
    const metadata = await fetchLnurlPayMetadata(lightningAddress);
    return (metadata as any).nostrPubkey ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Internal
// ---------------------------------------------------------------------------

interface LnurlPayMetadata {
  callback: string;
  minSendable: number;  // millisats
  maxSendable: number;  // millisats
  tag: string;
}

async function fetchLnurlPayMetadata(lightningAddress: string): Promise<LnurlPayMetadata> {
  const url = lnurlPayUrl(lightningAddress);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch LNURL-pay metadata from ${url}: ${res.status}`);

  const data = await res.json();
  if (data.status === 'ERROR') throw new Error(`LNURL error: ${data.reason}`);
  if (data.tag !== 'payRequest') throw new Error(`Unexpected LNURL tag: ${data.tag}`);

  return data as LnurlPayMetadata;
}

function lnurlPayUrl(lightningAddress: string): string {
  // Lightning address format: user@domain → https://domain/.well-known/lnurlp/user
  if (lightningAddress.includes('@')) {
    const [user, domain] = lightningAddress.split('@');
    return `https://${domain}/.well-known/lnurlp/${user}`;
  }
  // Raw LNURL (bech32) — not supported yet, but give a clear error
  throw new Error(`Raw LNURL bech32 is not supported; use a lightning address (user@domain)`);
}
