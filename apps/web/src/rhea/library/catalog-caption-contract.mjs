import { forumId } from './forum-contract.mjs';

export const catalogCaptionBatch = 5;
export const catalogCaptionRequestLimit = 50_000;

const title = value => typeof value === 'string' && value.length <= 512 && value.trim() &&
  !/[\p{Cc}\u2028\u2029]/u.test(value);
const caption = value => typeof value === 'string' && value.length <= 1024;
const outcomes = new Set(['updated', 'current', 'changed', 'ineligible']);

export function catalogCaptionInput(value) {
  if (!value || Object.keys(value).length !== 4 || value.confirm !== true ||
      typeof value.channelId !== 'string' || !/^[1-9][0-9]{0,18}$/.test(value.channelId) || !forumId(value.topicId) ||
      !Array.isArray(value.posts) || !value.posts.length || value.posts.length > catalogCaptionBatch ||
      new Set(value.posts.map(post => post?.id)).size !== value.posts.length ||
      value.posts.some(post => !post || Object.keys(post).length !== 4 || !forumId(post.id) ||
        !title(post.filename) || !title(post.name) || !caption(post.caption))) return null;
  return { channelId: value.channelId, topicId: value.topicId, confirm: true,
    posts: value.posts.map(({ id, filename, name, caption }) => ({ id, filename, name, caption })) };
}

export function catalogCaptionResponse(results) {
  if (!Array.isArray(results) || !results.length || results.length > catalogCaptionBatch ||
      new Set(results.map(result => result?.id)).size !== results.length ||
      results.some(result => !forumId(result?.id) || !outcomes.has(result.outcome))) return null;
  return results.map(({ id, outcome }) => ({ id, outcome }));
}

export const captionWithReleaseName = (name, caption) => caption ? name + '\n' + caption : name;
export const hasReleaseCaption = (caption, name) => caption?.split(/\r?\n/, 1)[0] === name;
