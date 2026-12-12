export const demoSessionKey = 'cs.admin.demo.session';
export type DemoSession = { token: string; expiresAt?: number };

export function readDemoSession(): DemoSession | null {
  try {
    const raw = localStorage.getItem(demoSessionKey);
    if (!raw) return null;
    const session = JSON.parse(raw);
    // Older demo servers enforce the deadline without returning it to the client.
    if (typeof session?.token === 'string' && session.token &&
        (session.expiresAt === undefined || Number.isFinite(session.expiresAt))) {
      return session;
    }
  } catch {
    // Storage can be unavailable in a restricted browser.
  }
  return null;
}

export function saveDemoSession(session: DemoSession) {
  try {
    localStorage.setItem(demoSessionKey, JSON.stringify(session));
  } catch {
    // The current page can still use its in-memory session.
  }
}

export function removeDemoSession(token: string) {
  const saved = readDemoSession();
  if (saved?.token === token) localStorage.removeItem(demoSessionKey);
}
