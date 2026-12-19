// Fragments are never sent with the document request. Erase them before
// rendering or doing any asynchronous work, including failure paths.
export function takeInvitation(hash: string, clear: () => void) {
  if (!hash.startsWith('#invite/')) return;
  clear();
  return /^#invite\/([\w-]{43})$/.exec(hash)?.[1] ?? '';
}
export async function redeem(code: string) {
  if (!code) throw new Error('邀请链接不完整，请重新打开原链接。');
  const response = await fetch('/api/invite', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
    redirect: 'error',
    credentials: 'same-origin',
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new Error(error?.error || '邀请暂时不可用，请重新打开原链接。');
  }
}
