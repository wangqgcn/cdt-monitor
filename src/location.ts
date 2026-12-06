/**
 * Where the Durable Object runs, and the IP its outgoing requests (Alibaba Cloud, Telegram)
 * currently use, read from Cloudflare's trace endpoint. Shown on the /setup result page.
 */

const TRACE_URL = 'https://www.cloudflare.com/cdn-cgi/trace';
const TIMEOUT_MS = 5_000;

export interface Location {
  colo: string;    // data center, IATA airport code such as NRT
  country: string; // ISO country of the egress IP
  ip: string;      // current egress IP (changes over time)
}

/** Common data centers; anything else is shown by its code. */
const COLOS: Record<string, string> = {
  HKG: '香港', NRT: '东京', KIX: '大阪', ICN: '首尔', TPE: '台北', SIN: '新加坡',
  BKK: '曼谷', KUL: '吉隆坡', SYD: '悉尼', BOM: '孟买',
  SJC: '圣何塞', LAX: '洛杉矶', SEA: '西雅图', ORD: '芝加哥', IAD: '阿什本', EWR: '纽瓦克', DFW: '达拉斯',
  FRA: '法兰克福', AMS: '阿姆斯特丹', LHR: '伦敦', CDG: '巴黎',
};

export function coloName(colo: string): string {
  const city = COLOS[colo];
  return city ? `${colo}（${city}）` : colo || '未知';
}

/** Parse the key=value lines of /cdn-cgi/trace. */
export function parseTrace(text: string): Location {
  const fields = new Map<string, string>();
  for (const line of text.split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) fields.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  return { colo: fields.get('colo') ?? '', country: fields.get('loc') ?? '', ip: fields.get('ip') ?? '' };
}

export async function locate(fetchImpl: typeof fetch = fetch): Promise<Location> {
  const response = await fetchImpl(TRACE_URL, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`trace HTTP ${response.status}`);
  return parseTrace(await response.text());
}
