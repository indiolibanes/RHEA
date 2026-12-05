import { forumId } from './forum-contract.mjs';

export const mirrorLimit = 20;
export const mirrorTestTopic = 'RHEA Mirror Test';
const operations = new Set(['mirrorstatus', 'mirrorpreview', 'mirrorapprove', 'mirrornext']);
const issueCodes = new Set(['account_unverified', 'group_unavailable', 'group_not_forum',
  'group_not_owned', 'group_protected', 'topic_missing', 'topic_name', 'dual_topic_name', 'topic_closed',
  'history_unverified', 'history_limit', 'unsupported_post', 'album_or_reply', 'insertion_splits_album', 'cover_order',
  'receipt_unconfirmed', 'checkpoint_invalid', 'checkpoint_write_failed', 'rebuild_pending', 'source_empty',
  'destination_not_empty', 'destination_in_use', 'destination_changed', 'selection_changed', 'backup_unconfigured']);

const postDetails = new Set(['service_event', 'reply', 'protected_or_temporary', 'forwarded_or_bot',
  'text_format', 'text_length', 'text_bounds', 'text_mention', 'text_entity',
  'media_type', 'media_reference', 'filename', 'file_size', 'large_file_size']);
const sourceLayoutDetails = new Set(['partial_album', 'album_order', 'invalid_album', 'invalid_selection',
  'reply_target_missing', 'reply_order', 'reply_cycle']);
const destinationDetails = new Set(['unreadable_history', 'different_ids', 'different_layout', 'different_post']);
// What differs in one copied post: categories, positions and counts only. Never caption text, names or identifiers.
const differenceFields = ['text', 'format', 'attachment', 'reply', 'album'];
const formatKinds = new Set(['Bold', 'Italic', 'Underline', 'Strike', 'Spoiler', 'Code', 'Pre', 'Url', 'TextUrl', 'Blockquote',
  'CustomEmoji', 'FormattedDate', 'Mention', 'Hashtag', 'Cashtag', 'Email', 'Phone', 'BotCommand']);
const characterClasses = new Set(['space', 'control', 'format', 'letter', 'mark', 'number', 'punctuation', 'symbol', 'other', 'end']);
const within = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;

function postDifference(issue) {
  if (!Array.isArray(issue.fields)) return {};
  const fields = differenceFields.filter(field => issue.fields.includes(field));
  if (!fields.length) return {};
  const kinds = Array.isArray(issue.formatKinds) ? [...formatKinds].filter(kind => issue.formatKinds.includes(kind)) : [];
  return { fields,
    ...(fields.includes('text') && within(issue.textAt, 0, 4096) && within(issue.textDelta, -4096, 4096) &&
      characterClasses.has(issue.textFrom) && characterClasses.has(issue.textTo) &&
      { textAt: issue.textAt, textDelta: issue.textDelta, textFrom: issue.textFrom, textTo: issue.textTo }),
    ...(fields.includes('format') && within(issue.formatExtra, 0, 4096) && within(issue.formatMissing, 0, 4096) &&
      { formatExtra: issue.formatExtra, formatMissing: issue.formatMissing, ...(kinds.length && { formatKinds: kinds }) }) };
}

export function mirrorIssue(issue) {
  const telegramCode = typeof issue?.telegramCode === 'string' && /^[A-Z][A-Z0-9_]{2,63}$/.test(issue.telegramCode) ?
    issue.telegramCode : undefined;
  if (issue?.code === 'retries_exhausted' && issue.side === 'reader') {
    return { side: issue.side, code: issue.code, ...(telegramCode && { telegramCode }) };
  }
  if (issue?.code === 'telegram_rejected' && ['local', 'destination'].includes(issue.side) && forumId(issue.postId) && telegramCode) {
    return { side: issue.side, code: issue.code, postId: issue.postId, telegramCode,
      ...(issue.detail === 'inserted_cover' && { detail: issue.detail }) };
  }
  if (!issueCodes.has(issue?.code)) return undefined;
  if (issue.code === 'destination_in_use') return issue.side === 'local' ? { side: 'local', code: issue.code } : undefined;
  if (issue.code === 'account_unverified') return issue.side === 'account' ? { side: 'account', code: issue.code } : undefined;
  if (['checkpoint_invalid', 'checkpoint_write_failed', 'rebuild_pending'].includes(issue.code)) {
    return issue.side === 'journal' ? { side: 'journal', code: issue.code } : undefined;
  }
  if (issue.code === 'receipt_unconfirmed') {
    if (!['local', 'destination'].includes(issue.side)) return undefined;
    return { side: issue.side, code: issue.code, ...(forumId(issue.postId) && { postId: issue.postId }) };
  }
  if (!['source', 'destination', 'local'].includes(issue.side) ||
      (issue.code === 'source_empty' && issue.side !== 'source') ||
      (['destination_not_empty', 'destination_changed'].includes(issue.code) && issue.side === 'source') ||
      (issue.code === 'backup_unconfigured' && issue.side !== 'destination')) return undefined;
  const result = { side: issue.side, code: issue.code };
  if (issue.code === 'destination_not_empty' && issue.detail === 'archived_rebuild') return { ...result, detail: issue.detail };
  if (issue.code === 'album_or_reply' && issue.side === 'source' && sourceLayoutDetails.has(issue.detail)) {
    return { ...result, detail: issue.detail, ...(forumId(issue.postId) && { postId: issue.postId }),
      ...(forumId(issue.relatedPostId) && { relatedPostId: issue.relatedPostId }),
      ...(forumId(issue.sourceTopicId) && { sourceTopicId: issue.sourceTopicId }) };
  }
  if (issue.code === 'destination_changed' && destinationDetails.has(issue.detail)) {
    return { ...result, detail: issue.detail, ...(forumId(issue.postId) && { postId: issue.postId }),
      ...(['different_post', 'different_layout'].includes(issue.detail) && postDifference(issue)),
      ...(issue.detail === 'different_ids' && forumId(issue.unexpectedCount) && { unexpectedCount: issue.unexpectedCount }),
      ...(issue.detail === 'different_ids' && forumId(issue.missingCount) && { missingCount: issue.missingCount }) };
  }
  if (issue.code === 'history_limit' && issue.side === 'source' && issue.detail === 'scan_budget') return { ...result, detail: issue.detail };
  if (issue.code === 'cover_order' && issue.side === 'source' && forumId(issue.postId)) {
    const known = ['reply', 'album'].includes(issue.detail) &&
      forumId(issue.movedPostId) && forumId(issue.relatedPostId);
    return { ...result, postId: issue.postId, ...(known && { detail: issue.detail, movedPostId: issue.movedPostId,
      relatedPostId: issue.relatedPostId, ...(forumId(issue.sourceTopicId) && { sourceTopicId: issue.sourceTopicId }) }) };
  }
  if (issue.code === 'insertion_splits_album' && issue.side === 'source' && forumId(issue.postId)) {
    return { ...result, postId: issue.postId };
  }
  if (issue.code === 'unsupported_post' && forumId(issue.postId) && postDetails.has(issue.detail)) {
    return { ...result, postId: issue.postId, detail: issue.detail };
  }
  return result;
}

const token = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);

export const isMirrorOperation = operation => operations.has(operation);

export function mirrorInput(operation, input) {
  if (operation !== 'mirrorapprove') return input === undefined ? {} : null;
  if (!input || Object.keys(input).length !== 2 || input.confirm !== true || !token(input.approval)) return null;
  return { approval: input.approval, confirm: true };
}

export function mirrorResponse(state, value, limit = mirrorLimit) {
  if (state === 'mirror_idle') return {};
  if (!value || !Number.isInteger(value.total) || value.total < 1 || value.total > limit) return null;
  if (state === 'mirror_preview') {
    if (!token(value.approval) || !Number.isSafeInteger(value.expiresAt) ||
        typeof value.source !== 'string' || typeof value.destination !== 'string' ||
        (value.localDestination !== undefined && typeof value.localDestination !== 'string') ||
        !Array.isArray(value.posts) || value.posts.length !== value.total ||
        new Set(value.posts.map(post => post?.id)).size !== value.total ||
        value.posts.some(post => !forumId(post?.id) ||
          !['photo', 'document', 'video', 'text'].includes(post.kind) || typeof post.label !== 'string' ||
          (post.detachedReplyTo !== undefined && (!forumId(post.detachedReplyTo) || post.detachedReplyTo === post.id)))) return null;
    return { total: value.total, approval: value.approval, expiresAt: value.expiresAt,
      source: value.source.slice(0, 256), destination: value.destination.slice(0, 256),
      ...(value.localDestination !== undefined && { localDestination: value.localDestination.slice(0, 256) }),
      posts: value.posts.map(({ id, kind, label, detachedReplyTo }) => ({ id, kind, label: label.slice(0, 380),
        ...(detachedReplyTo !== undefined && { detachedReplyTo }) })) };
  }
  const validCopies = copies => Array.isArray(copies) && copies.length <= value.total &&
    new Set(copies.map(copy => copy?.sourceId)).size === copies.length &&
    copies.every((copy, i) => forumId(copy?.sourceId) && forumId(copy?.destinationId) &&
      (!i || copy.destinationId > copies[i - 1].destinationId));
  const mapped = copies => copies.map(({ sourceId, destinationId }) => ({ sourceId, destinationId }));
  if (!validCopies(value.copies) || (state === 'mirror_done' && value.copies.length !== value.total)) return null;
  const result = { total: value.total, copies: mapped(value.copies) };
  if (value.localCopies === undefined) return result;
  if (!validCopies(value.localCopies) || (value.copies.length && value.localCopies.length !== value.total) ||
      value.copies.some((copy, i) => copy.sourceId !== value.localCopies[i].sourceId)) return null;
  return { ...result, localCopies: mapped(value.localCopies) };
}
