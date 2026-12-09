const detailViews = {
  document: 'documents',
  conversation: 'conversations',
  handoff: 'handoffs',
} as const;
type DetailKey = keyof typeof detailViews;
const detailKeys = Object.keys(detailViews) as DetailKey[];
const views = ['documents', 'new-document', 'imports', 'reference-sites', 'installations',
  'test-chat', 'conversations', 'chat-settings', 'handoffs'] as const;
export type AdminView = typeof views[number];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function adminHref(bot: string, view: AdminView, id = '') {
  const params = new URLSearchParams({ bot });
  const key = view === 'imports' ? 'document' : detailKeys.find(key => detailViews[key] === view);
  if (key && id) params.set(key, id);
  if (!id || view === 'imports') params.set('view', view);
  return '/admin/?' + params;
}

export function readAdminRoute(params: URLSearchParams) {
  const bot = (params.get('bot') ?? '').toLowerCase();
  const keys = detailKeys.filter(key => params.has(key));
  const key = keys[0];
  const id = key ? (params.get(key) ?? '').toLowerCase() : '';
  const requested = params.get('view');
  const view = views.find(value => value === requested) ?? (key ? detailViews[key] : 'documents');
  const home = !params.has('bot') && !key && requested === null;
  const validBot = params.getAll('bot').length === 1 && uuid.test(bot);
  const validView = params.getAll('view').length <= 1 && (requested === null || requested === view);
  const matchesDetail = key && (view === detailViews[key] || (key === 'document' && view === 'imports'));
  const validDetail = !key || (keys.length === 1 && matchesDetail && params.getAll(key).length === 1 && uuid.test(id));
  const valid = home || (validBot && validView && validDetail);
  return { bot, view, id, home, valid };
}

export function adminLoginPath(search: string) {
  const route = readAdminRoute(new URLSearchParams(search));
  if (route.home) return '/admin/';
  return route.valid ? adminHref(route.bot, route.view, route.id) : '/admin/?bot=invalid';
}

export function navigateAdmin(href: string, replace = false) {
  if (location.pathname + location.search === href) return;
  if (replace) history.replaceState(null, '', href);
  else history.pushState(null, '', href);
}
