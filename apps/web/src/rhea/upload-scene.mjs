// The scene is a view of the actual queue; transfer completion is distinct from Drive confirmation.
export function uploadSceneState(items) {
  if (!items.length) return { phase: 'idle', percent: 0, headline: 'Aguardando arquivos', detail: 'Escolha os arquivos para iniciar o envio.', bytes: 0, total: 0 };
  const total = items.reduce((sum, item) => sum + Math.max(0, item.size || 0), 0);
  const allSynced = items.every(item => item.state === 'synced');
  const has = (...states) => items.some(item => states.includes(item.state));
  const phase = allSynced ? 'synced' : has('failed', 'conflict') ? 'failed' : has('offline', 'login', 'paused') ? 'paused' :
    has('uploading') ? 'uploading' : has('confirming') ? 'confirming' : has('waiting') ? 'waiting' : 'cancelled';
  const headlines = { synced: 'Envio confirmado', failed: 'Atenção à fila', paused: 'Envio pausado', uploading: 'Enviando ao Drive',
    confirming: 'Confirmando no Drive', waiting: 'Preparando envio', cancelled: 'Envio cancelado' };
  const detail = { synced: 'Todos os arquivos foram confirmados no Drive.', failed: 'Confira os arquivos sinalizados na fila.',
    paused: 'Confira a conexão e as ações disponíveis na fila.', uploading: 'Acompanhe os arquivos na fila abaixo.',
    confirming: 'Aguardando a confirmação do Google Drive.', waiting: 'Os arquivos estão sendo preparados.',
    cancelled: 'Confira a fila para ver quais envios foram cancelados.' }[phase];
  const transferred = items.reduce((sum, item) => sum + (item.state === 'synced' ? Math.max(0, item.size || 0) :
    Math.min(Math.max(0, item.offset || 0), Math.max(0, item.size || 0))), 0);
  const percent = allSynced ? 100 : total ? Math.min(99, Math.floor(transferred / total * 100)) : 0;
  return { phase, headline: headlines[phase], detail, percent, bytes: transferred, total };
}

export function formatUploadBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return new Intl.NumberFormat('pt-BR', { maximumFractionDigits: index ? 1 : 0 }).format(bytes / (1024 ** index)) + ' ' + units[index];
}
