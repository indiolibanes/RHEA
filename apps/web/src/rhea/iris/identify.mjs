// Names an image from public reverse-image indexes: IQDB (no key) and SauceNAO (optional key).
// Both lead to the Danbooru post of the same artwork, whose tags name the characters and the work.
// The browser sends a small JPEG thumbnail: IQDB refuses files above 8 MB, and gallery originals are larger.
const generic = /^(?:original|unknown|unidentified|commentary.*|.*_request)$/i;
const minimum = 80;

export function tagList(value) {
  if (typeof value !== 'string' || value.length > 4000) return [];
  return value.trim().split(/\s+/).filter(tag => tag && !generic.test(tag));
}

const words = text => text.replace(/\b\p{Ll}/gu, letter => letter.toUpperCase());
const clean = tag => words(tag.replace(/_\([^)]*\)$/, '').replaceAll('_', ' ').replaceAll(':', ' ').replace(/\s+/g, ' ').trim());

// "Kafka (Honkai Star Rail)"; up to three characters; the work only when it is unambiguous.
export function danbooruTitle(post) {
  const names = [...new Set(tagList(post?.tag_string_character).map(clean))].filter(name => /^\p{L}/u.test(name));
  if (!names.length || names.length > 3) return null;
  const works = tagList(post?.tag_string_copyright);
  return (names.join(', ') + (works.length === 1 ? ' (' + clean(works[0]) + ')' : '')).slice(0, 100);
}

// IQDB lists the query first, then one table per match: a post link and "NN% similarity".
// Links appear as /post/show/ID or /posts/ID depending on the page version.
export function parseIqdb(html) {
  const matches = [];
  for (const [, block] of String(html).slice(0, 512 * 1024).matchAll(/<table>([\s\S]*?)<\/table>/g)) {
    if (/Your image|No relevant matches/i.test(block)) continue;
    const id = Number(/danbooru\.donmai\.us\/posts?(?:\/show)?\/(\d{1,12})/.exec(block)?.[1]);
    const similarity = Number(/(\d{1,3}(?:\.\d+)?)%\s*similarity/i.exec(block)?.[1]);
    if (Number.isSafeInteger(id) && id > 0 && similarity >= minimum) matches.push({ id, similarity });
  }
  return matches.slice(0, 3);
}

export function parseSauceNao(data) {
  const matches = [];
  for (const result of Array.isArray(data?.results) ? data.results.slice(0, 8) : []) {
    const similarity = Number(result?.header?.similarity);
    const id = result?.data?.danbooru_id;
    if (similarity >= minimum && Number.isSafeInteger(id) && id > 0) matches.push({ id, similarity });
  }
  return matches.slice(0, 3);
}

const reason = error => error?.status === 429 ? 'pediu uma pausa'
  : error?.status ? 'indisponível (HTTP ' + error.status + ')' : 'indisponível';

// target is { blob } for a thumbnail or { url }. readJson/readText fetch fixed public hosts and
// sendJson/sendText post a form to them. Errors with status 429 stop the lookup. The result carries
// the match, or null, and a note per source saying why nothing was found.
export async function identifyOnline(target, { readJson, readText, sendJson, sendText, sauceKey }) {
  const notes = [];
  const sources = [];
  const fields = extra => {
    const form = new FormData();
    for (const [key, value] of Object.entries(extra)) form.append(key, value);
    form.append('file', target.blob, 'image.jpg');
    return form;
  };
  if (sauceKey) {
    sources.push(['SauceNAO', async () => {
      const base = { output_type: '2', api_key: sauceKey, numres: '8', db: '9' };
      return parseSauceNao(target.blob ? await sendJson('https://saucenao.com/search.php', fields(base))
        : await readJson('https://saucenao.com/search.php?' + new URLSearchParams({ ...base, url: target.url })));
    }]);
  } else notes.push('SauceNAO sem chave');
  sources.push(['IQDB', async () => parseIqdb(target.blob
    ? await sendText('https://iqdb.org/', fields({ 'service[]': '1' }))
    : await readText('https://iqdb.org/?' + new URLSearchParams({ url: target.url, 'service[]': '1' })))]);
  let pause = null;
  for (const [source, search] of sources) {
    let matches;
    try { matches = await search(); }
    catch (error) {
      if (error?.status === 429) pause = error;
      notes.push(source + ' ' + reason(error));
      continue;
    }
    if (!matches.length) { notes.push(source + ' sem correspondência'); continue; }
    for (const { id, similarity } of matches) {
      let post;
      try { post = await readJson('https://danbooru.donmai.us/posts/' + id + '.json'); }
      catch (error) { notes.push('Danbooru ' + reason(error)); continue; }
      const name = danbooruTitle(post);
      if (name) return { match: { name, kind: source + ' · Danbooru', score: similarity / 100,
        page: 'https://danbooru.donmai.us/posts/' + id }, notes };
      notes.push(source + ' achou o post, sem personagem nas etiquetas');
    }
  }
  if (pause && !notes.some(note => note.includes('sem correspondência'))) throw pause;
  return { match: null, notes };
}

// Other names of a character or work, from Danbooru: the tag ("marcille_donato") and the wiki's other names
// ("マルシル"), which are how Pixiv tags write it. The Shaft is searched with all of them.
const categories = { 3: 'work', 4: 'character' };
const tagQuery = term => term.normalize('NFKC').trim().toLowerCase().replace(/[\s_]+/g, '_').replace(/[*,\\]/g, '');

export async function otherNames(term, { readJson }) {
  const query = tagQuery(String(term ?? ''));
  if (query.length < 2 || query.length > 60) return [];
  const search = pattern => readJson('https://danbooru.donmai.us/tags.json?search[name_or_alias_matches]=' +
    encodeURIComponent(pattern) + '&search[hide_empty]=true&search[order]=count&limit=20&only=name,category,post_count');
  let tags = (await search(query + '*')).filter?.(tag => categories[tag?.category]) ?? [];
  // "vivian" also finds "vivian_banshee" above; a later word ("shogun" in "raiden_shogun") needs a second look.
  if (!tags.length) tags = (await search('*_' + query + '*')).filter?.(tag => categories[tag?.category]) ?? [];
  const found = [];
  for (const tag of tags.filter(tag => typeof tag.name === 'string').slice(0, 3)) {
    let wiki = [];
    try {
      wiki = await readJson('https://danbooru.donmai.us/wiki_pages.json?search[title]=' + encodeURIComponent(tag.name) +
        '&only=title,other_names&limit=1');
    } catch { /* The tag alone still names it. */ }
    const others = (Array.isArray(wiki?.[0]?.other_names) ? wiki[0].other_names : [])
      .filter(name => typeof name === 'string' && name.length <= 60 && !/^https?:/i.test(name)).slice(0, 12);
    found.push({ name: clean(tag.name), tag: tag.name, kind: categories[tag.category], posts: Number(tag.post_count) || 0,
      aliases: [...new Set([clean(tag.name), ...others])] });
  }
  return found;
}
