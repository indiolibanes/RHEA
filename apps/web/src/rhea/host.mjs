// The one interface file each host owns. RHEA is the source of the interface; other hosts
// (the Private, later a portfolio subdomain) receive a mirrored copy and keep only this
// file — plus their server modules — as their own. See apps/web/MIRROR.md.
export const host = Object.freeze({
  // Pages Functions prefix that serves Drive, Telegram, metadata and InfoAnime.
  api: '/api/rhea',
  publishedCollectionRoute: true,
  // Prefix of the request headers the Drive functions read (X-Rhea-Account, ...).
  header: 'X-Rhea',
  // Prefix of browser storage that must survive a reload (IndexedDB, BroadcastChannel).
  storage: 'rhea',
  // Namespace of the MCP scopes and tool names this host serves (`rhea_*`; the Private keeps `relay_*`).
  tools: 'rhea',
  // Words shown in the pages.
  name: 'RHEA',
  context: '',
  home: '/',
  homeLabel: 'Voltar ao início da RHEA',
  title: '',
  intro: 'Organize arquivos do Drive e gerencie assistentes em um só lugar.',
});

export const apiPath = action => host.api + '/' + action;
export const headerName = suffix => host.header + '-' + suffix;
export const pageTitle = page => [page, host.name].filter(Boolean).join(' · ') + host.title;
