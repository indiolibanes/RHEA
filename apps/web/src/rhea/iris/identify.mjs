// Names an image from public reverse-image indexes: IQDB (no key) and SauceNAO (optional key).
// Both return the Danbooru post of the same artwork, whose tags name the characters and the work.
const generic = /^(?:original|unknown|unidentified|commentary.*|.*_request)$/i;
const minimum = 85;

export function tagList(value) {
  if (typeof value !== 'string' || value.length > 4000) return [];
  return value.trim().split(/\s+/).filter(tag => tag && !generic.test(tag));
}

const words = text => text.replace(/\b\p{Ll}/gu, letter => letter.toUpperCase());
const character = tag => words(tag.replace(/_\([^)]*\)$/, '').replaceAll('_', ' ').trim());
const work = tag => words(tag.replace(/_\([^)]*\)$/, '').replaceAll('_', ' ').replaceAll(':', ' ').replace(/\s+/g, ' ').trim());

// "Kafka (Honkai Star Rail)"; up to three characters; the work only when it is unambiguous.
export function danbooruTitle(post) {
  const names = [...new Set(tagList(post?.tag_string_character).map(character))].filter(name => /^\p{L}/u.test(name));
  if (!names.length || names.length > 3) return null;
  const works = tagList(post?.tag_string_copyright);
  const label = names.join(', ') + (works.length === 1 ? ' (' + work(works[0]) + ')' : '');
  return label.slice(0, 100);
}

// IQDB lists the query first, then one table per match: a post link and "NN% similarity".
export function parseIqdb(html) {
  const matches = [];
  for (const [, block] of String(html).slice(0, 512 * 1024).matchAll(/<table>([\s\S]*?)<\/table>/g)) {
    if (/Your image|No relevant matches/i.test(block)) continue;
    const id = Number(/danbooru\.donmai\.us\/posts\/(\d{1,12})/.exec(block)?.[1]);
    const similarity = Number(/(\d{1,3})% similarity/.exec(block)?.[1]);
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

// readJson(url) and readText(url) fetch fixed public hosts; errors with status 429 stop the lookup.
export async function identifyOnline(file, { readJson, readText, sauceKey }) {
  const sources = [];
  if (sauceKey) sources.push(['SauceNAO', async () => parseSauceNao(await readJson('https://saucenao.com/search.php?' +
    new URLSearchParams({ output_type: '2', api_key: sauceKey, numres: '8', db: '9', url: file })))]);
  sources.push(['IQDB', async () => parseIqdb(await readText('https://iqdb.org/?' +
    new URLSearchParams({ url: file, 'service[]': '1' })))]);
  let pause = null;
  for (const [source, search] of sources) {
    let matches;
    try { matches = await search(); }
    catch (error) {
      if (error?.status === 429) pause = error;
      continue;
    }
    for (const { id, similarity } of matches) {
      const name = danbooruTitle(await readJson('https://danbooru.donmai.us/posts/' + id + '.json'));
      if (name) return { name, kind: source + ' · Danbooru', score: similarity / 100,
        page: 'https://danbooru.donmai.us/posts/' + id };
    }
  }
  if (pause) throw pause;
  return null;
}
