const items = document.querySelector('#cloud-items');
const status = document.querySelector('#cloud-status');
const trail = [];
let generation = 0;
function button(label, action) {
  const element = document.createElement('button');
  element.type = 'button';
  element.textContent = label;
  element.onclick = action;
  items.append(element);
}
async function openFolder(folder = 'root', page = '') {
  const request = ++generation;
  status.textContent = 'Consultando o Drive…';
  try {
    const query = new URLSearchParams({ list: '1', folder, page });
    const response = await fetch('/api/rhea/mobile-drive?' + query);
    const data = await response.json();
    if (request !== generation) return;
    items.replaceChildren();
    if (!response.ok || !data.connected) throw Error(data.error || 'Autorize o acesso ao Drive completo.');
    status.textContent = [ 'Meu Drive', ...trail.map(entry => entry.name) ].join(' / ');
    if (trail.length) button('Pasta anterior', () => { trail.pop(); openFolder(trail.at(-1)?.id); });
    for (const item of data.files) {
      if (item.mimeType === 'application/vnd.google-apps.folder') {
        button('Abrir ' + item.name, () => { trail.push(item); openFolder(item.id); });
      }
      button('Renomear ' + item.name, async () => {
        const name = window.prompt('Novo nome no Google Drive', item.name);
        if (!name || name === item.name) return;
        try {
          const result = await fetch('/api/rhea/mobile-drive-rename', { method: 'POST',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
              account: data.account, folder: data.folder.id, fileId: item.id, version: item.version, name,
            }) });
          if (!result.ok) throw Error((await result.json()).error);
          if (generation === request) await openFolder(folder, page);
        } catch (error) { status.textContent = error.message; }
      });
    }
    if (!data.files.length) status.textContent += ' · Pasta vazia';
    if (data.next) button('Próxima página', () => openFolder(folder, data.next));
  } catch (error) {
    if (request === generation) status.textContent = error.message;
  }
}
document.querySelector('#cloud-open')?.addEventListener('click', () => { trail.length = 0; openFolder(); });
