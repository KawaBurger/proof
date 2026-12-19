import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, open, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { containsProviderKey } from './credentials.js';

const sha256 = (data: string) => createHash('sha256').update(data).digest('hex');
const nonce = () => randomBytes(24).toString('base64url');
const maxHtml = 2 * 1024 * 1024;

export function artifacts(root: string) {
  function location(digest: string) {
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid artifact identifier');
    return join(root, digest + '.html');
  }

  async function read(digest: string) {
    const file = await open(location(digest), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > maxHtml) throw new Error('Invalid artifact');
      const html = await file.readFile('utf8');
      if (sha256(html) !== digest || containsProviderKey(html)) throw new Error('Artifact integrity failure');
      return html;
    } finally {
      await file.close();
    }
  }

  async function save({ digest, html }: { digest: string; html: string }) {
    const dest = location(digest);
    if (Buffer.byteLength(html) > maxHtml || sha256(html) !== digest || containsProviderKey(html)) {
      throw new Error('Invalid artifact');
    }
    await mkdir(root, { recursive: true, mode: 0o700 });
    const temp = join(root, '.' + nonce());
    try {
      await writeFile(temp, html, { flag: 'wx', mode: 0o444 });
      // Publish only completed bytes. Never replace an existing digest.
      await link(temp, dest).catch(async (error) => {
        if (error.code !== 'EEXIST') throw error;
        await read(digest);
      });
    } finally {
      await unlink(temp).catch(() => {});
    }
  }

  return { read, save };
}

// Short-lived read capability for exactly one built document. No project token
// or API origin is passed through to untrusted application JavaScript.
export function previewTickets(ttlMs = 300_000) {
  const tickets = new Map<string, { digest: string; expires: number }>();
  return {
    issue(digest: string) {
      const now = Date.now();
      for (const [key, ticket] of tickets) if (ticket.expires <= now) tickets.delete(key);
      if (tickets.size >= 512) tickets.delete(tickets.keys().next().value!);
      const token = nonce();
      tickets.set(token, { digest, expires: now + ttlMs });
      return token;
    },
    resolve(token: string) {
      const ticket = tickets.get(token);
      return ticket && ticket.expires > Date.now() ? ticket.digest : undefined;
    },
  };
}
