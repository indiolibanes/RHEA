import { forumId } from './forum-contract.mjs';

export const catalogCaptionBatch = 5;
export const catalogCaptionRequestLimit = 50_000;

const title = value => typeof value === 'string' && value.length <= 512 && value.trim() &&
  !/[\p{Cc}\u2028\u2029]/u.test(value);
const caption = value => typeof value === 'string' && value.length <= 1024;
const outcomes = new Set(['updated', 'current', 'changed', 'ineligible']);
// A cover receives the provider's technical sheet below its own caption; the link identifies a sheet already there.
export const coverDetailsLimit = 900;
const malLink = /https:\/\/myanimelist\.net\/anime\/\d{1,9}/u;
const details = value => typeof value === 'string' && value.length <= coverDetailsLimit && value.trim() &&
  malLink.test(value) && !/[\x00-\x09\x0b-\x1f\x7f\u2028\u2029]/u.test(value);
export const hasCoverDetails = value => /myanimelist\.net\/anime\/\d/u.test(value ?? '');
export const captionWithCoverDetails = (caption, sheet) => caption ? caption + '\n\n' + sheet : sheet;
const validPost = post => post && Object.keys(post).length === 4 && forumId(post.id) && caption(post.caption) && (
  post.kind === 'cover' ? details(post.details) && captionWithCoverDetails(post.caption, post.details).length <= 1024 :
    title(post.filename) && title(post.name));

export function catalogCaptionInput(value) {
  if (!value || Object.keys(value).length !== 4 || value.confirm !== true ||
      typeof value.channelId !== 'string' || !/^[1-9][0-9]{0,18}$/.test(value.channelId) || !forumId(value.topicId) ||
      !Array.isArray(value.posts) || !value.posts.length || value.posts.length > catalogCaptionBatch ||
      new Set(value.posts.map(post => post?.id)).size !== value.posts.length ||
      value.posts.some(post => !validPost(post))) return null;
  return { channelId: value.channelId, topicId: value.topicId, confirm: true,
    posts: value.posts.map(post => post.kind === 'cover' ? { id: post.id, kind: 'cover', details: post.details, caption: post.caption } :
      { id: post.id, filename: post.filename, name: post.name, caption: post.caption }) };
}

export function catalogCaptionResponse(results) {
  if (!Array.isArray(results) || !results.length || results.length > catalogCaptionBatch ||
      new Set(results.map(result => result?.id)).size !== results.length ||
      results.some(result => !forumId(result?.id) || !outcomes.has(result.outcome))) return null;
  return results.map(({ id, outcome }) => ({ id, outcome }));
}

export const captionWithReleaseName = (name, caption) => caption ? name + '\n' + caption : name;
export const hasReleaseCaption = (caption, name) => caption?.split(/\r?\n/, 1)[0] === name;

const formatNames = { TV: 'Série de TV', TV_SHORT: 'Série curta', MOVIE: 'Filme', SPECIAL: 'Especial', OVA: 'OVA', ONA: 'ONA', MUSIC: 'Clipe musical' };
const statusNames = { finished_airing: 'Finalizado', currently_airing: 'Em exibição', not_yet_aired: 'Ainda não exibido' };
const sourceNames = { original: 'Original', manga: 'Mangá', light_novel: 'Light novel', novel: 'Romance', visual_novel: 'Visual novel',
  web_manga: 'Web mangá', '4_koma_manga': 'Mangá 4-koma', game: 'Jogo', web_novel: 'Web novel', other: 'Outra' };
const ratingNames = { g: 'Livre (G)', pg: 'PG', pg_13: 'PG-13', r: 'R-17+', 'r+': 'R+', rx: 'Rx' };
const date = value => /^\d{4}-\d{2}-\d{2}$/u.test(value ?? '') ? value.split('-').reverse().join('/') : /^\d{4}(?:-\d{2})?$/u.test(value ?? '') ? value.split('-').reverse().join('/') : '';
const clean = value => String(value ?? '').replace(/[\x00-\x1f\x7f\u2028\u2029]+/gu, ' ').trim();
export const validMalCover = value => typeof value === 'string' && value.length <= 512 &&
  /^https:\/\/cdn\.myanimelist\.net\/images\/anime\/(?:[\w-]+\/)*[\w.-]+\.(?:png|jpe?g|webp)$/iu.test(value);

// The technical sheet written below a cover, in Portuguese, from a MyAnimeList entry. Optional lines are dropped,
// last first, until caption and sheet fit Telegram's 1024 characters; without the entry link nothing is written.
export function coverDetails(candidate, { caption = '', fansub, extended = false } = {}) {
  if (candidate?.provider !== 'mal' || !Number.isSafeInteger(candidate.id) || candidate.id < 1) return undefined;
  const title = clean(candidate.titles?.[0]);
  const episodes = Number.isSafeInteger(candidate.episodes) && candidate.episodes > 0 ?
    candidate.episodes + (candidate.episodes === 1 ? ' episódio' : ' episódios') : '';
  const run = [date(candidate.startDate), date(candidate.endDate)].filter(Boolean);
  const lines = [
    { keep: true, text: 'Ficha técnica' + (title ? ' · ' + title : '') },
    { keep: true, text: [formatNames[candidate.format], candidate.year, episodes,
      Number.isSafeInteger(candidate.duration) && candidate.duration > 0 ? candidate.duration + ' min por episódio' : ''].filter(Boolean).join(' · ') },
    { text: candidate.studios?.length ? (candidate.studios.length === 1 ? 'Estúdio: ' : 'Estúdios: ') + candidate.studios.map(clean).join(', ') : '' },
    { text: candidate.genres?.length ? 'Gêneros: ' + candidate.genres.map(clean).join(', ') : '' },
    { text: [run.length ? 'Exibição: ' + run.join(' a ') : '', statusNames[candidate.status]].filter(Boolean).join(' · ') },
    { text: [sourceNames[candidate.source] && 'Fonte: ' + sourceNames[candidate.source],
      ratingNames[candidate.rating] && 'Classificação: ' + ratingNames[candidate.rating],
      Number.isFinite(candidate.score) && candidate.score > 0 ? 'Nota no MyAnimeList: ' + candidate.score.toFixed(2) : ''].filter(Boolean).join(' · ') },
    { text: fansub ? 'Fansub: ' + clean(fansub) : '' },
    { text: extended ? [candidate.rank && 'Ranking MAL: #' + candidate.rank,
      candidate.popularity && 'Popularidade: #' + candidate.popularity,
      candidate.scoringUsers && 'Votos: ' + candidate.scoringUsers,
      candidate.members && 'Membros: ' + candidate.members].filter(Boolean).join(' · ') : '' },
    { text: extended ? [candidate.startSeason && 'Temporada MAL: ' + clean(candidate.startSeason),
      candidate.broadcast && 'Horário de exibição: ' + clean(candidate.broadcast)].filter(Boolean).join(' · ') : '' },
    { text: extended && candidate.titles?.length > 1 ? 'Outros títulos: ' + candidate.titles.slice(1).map(clean).join(' · ') : '' },
    { keep: true, text: 'https://myanimelist.net/anime/' + candidate.id },
  ].filter(line => line.text);
  const sheet = () => lines.map(line => line.text).join('\n');
  while (sheet().length > coverDetailsLimit || captionWithCoverDetails(caption, sheet()).length > 1024) {
    const index = lines.findLastIndex(line => !line.keep);
    if (index < 0) return undefined;
    lines.splice(index, 1);
  }
  const synopsis = extended && clean(candidate.synopsis);
  const room = Math.min(coverDetailsLimit - sheet().length, 1024 - captionWithCoverDetails(caption, sheet()).length) - 10;
  if (synopsis && room > 40) lines.splice(-1, 0, { text: 'Sinopse: ' +
    (synopsis.length <= room ? synopsis : synopsis.slice(0, room).replace(/[\uD800-\uDBFF]$/u, '').trimEnd() + '…') });
  return sheet();
}
