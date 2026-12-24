import * as http from 'node:http';

/**
 * POST a JSON body that arrives in two reads, cut inside the first multi-byte
 * character of `marker`, which must occur in `body`.
 */
export function postCutInside(
  url: string,
  body: string,
  marker: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  const bytes = Buffer.from(body);
  const cut = bytes.indexOf(Buffer.from(marker)) + 1;
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': String(bytes.length), ...headers },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
      },
    );
    req.on('error', reject);
    req.setNoDelay(true);
    req.write(bytes.subarray(0, cut));
    setTimeout(() => req.end(bytes.subarray(cut)), 50);
  });
}
