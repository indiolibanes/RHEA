import { forumId } from './forum-contract.mjs';
import { mirrorLimit, mirrorInput } from './mirror-contract.mjs';

export const organizationOperations = Object.freeze({
  organizepreview: 'mirrorpreview', organizeapprove: 'mirrorapprove',
  organizenext: 'mirrornext', organizestatus: 'mirrorstatus',
  rebuildpreview: 'mirrorpreview', rebuildapprove: 'mirrorapprove',
  rebuildnext: 'mirrornext', rebuildstatus: 'mirrorstatus',
});

export const isOrganizationOperation = operation => Object.hasOwn(organizationOperations, operation);
export const isRebuildOperation = operation => isOrganizationOperation(operation) && operation.startsWith('rebuild');
// Technical bounds of one reconstruction plan. Every layer (client, bridge, adapter, journal) derives from these.
// rebuildLimit: combined publications (current letter + selected Requests files) in a single plan. It was 240.
// rebuildIntakeLimit: Requests files in a legacy insertion plan. rebuildIntakeScan: Requests messages read, newest first,
// to reach the oldest selected file; a deeper file is refused with an explicit scan-budget message.
export const rebuildLimit = 480;
export const rebuildIntakeLimit = 60;
export const rebuildIntakeScan = 1200;
export const rebuildRequestLimit = 24_576;
// Journal budget: a plan with two destinations records at most two copies per publication. Measured at about
// 136 bytes per copy on the 243-publication fixture; 320 leaves room for retries, deferrals and cooldown records.
export const rebuildJournalBytesPerCopy = 320;
export const rebuildJournalLimit = rebuildLimit * 2 * rebuildJournalBytesPerCopy;

export function organizationInput(operation, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (isRebuildOperation(operation)) {
    const { currentTopicId, sourceTopicId, replacementTopicId, backupTopicId, beforeId, letter, ids, insertions, order,
      coverIds, blockIds, excludeIds, approval, confirm } = value;
    const approving = operation === 'rebuildapprove';
    if (Object.keys(value).length !== (approving ? 8 : 6) + Number(insertions !== undefined) + Number(order !== undefined) +
        Number(backupTopicId !== undefined) + Number(coverIds !== undefined) + Number(blockIds !== undefined) + Number(excludeIds !== undefined) ||
        ![currentTopicId, sourceTopicId, replacementTopicId].every(forumId) ||
        currentTopicId === 1 || replacementTopicId === 1 || (backupTopicId !== undefined && (!forumId(backupTopicId) || backupTopicId === 1)) ||
        new Set([currentTopicId, sourceTopicId, replacementTopicId]).size !== 3 ||
        (beforeId !== null && !forumId(beforeId)) || typeof letter !== 'string' || !/^[A-Z]$/.test(letter) ||
        !Array.isArray(ids) || (order === undefined && !ids.length) || ids.length > (order === undefined ? rebuildIntakeLimit : rebuildLimit) ||
        !ids.every(forumId) || new Set(ids).size !== ids.length) return null;
    if (order !== undefined) {
      if (beforeId !== null || insertions !== undefined || !Array.isArray(order) || !order.length ||
          order.length > rebuildLimit || !order.every(forumId)) return null;
      const included = new Set(order);
      if (included.size !== order.length || !ids.every(id => included.has(id))) return null;
      if (coverIds !== undefined && (!Array.isArray(coverIds) || !coverIds.length || coverIds.length > order.length ||
          new Set(coverIds).size !== coverIds.length || !coverIds.every(id => included.has(id)))) return null;
      if (blockIds !== undefined && (!Array.isArray(blockIds) || !blockIds.length || blockIds.length > order.length ||
          new Set(blockIds).size !== blockIds.length || !blockIds.every(id => included.has(id)))) return null;
      if (excludeIds !== undefined && (!Array.isArray(excludeIds) || !excludeIds.length || excludeIds.length + order.length > rebuildLimit ||
          new Set(excludeIds).size !== excludeIds.length || !excludeIds.every(id => forumId(id) && !included.has(id)))) return null;
    } else if (coverIds !== undefined || blockIds !== undefined || excludeIds !== undefined) return null;
    if (insertions !== undefined) {
      if (beforeId !== null || !Array.isArray(insertions) || insertions.length < 2 || insertions.length > ids.length ||
          insertions.some(slot => !slot || Object.keys(slot).length !== 2 ||
            (slot.beforeId !== null && !forumId(slot.beforeId)) ||
            !Array.isArray(slot.ids) || !slot.ids.length || slot.ids.length > ids.length ||
            !slot.ids.every(forumId)) || new Set(insertions.map(slot => slot.beforeId)).size !== insertions.length ||
          JSON.stringify(insertions.flatMap(slot => slot.ids)) !== JSON.stringify(ids)) return null;
    }
    const confirmation = approving ? mirrorInput('mirrorapprove', { approval, confirm }) : {};
    return confirmation && { currentTopicId, sourceTopicId, replacementTopicId, ...(backupTopicId !== undefined && { backupTopicId }), beforeId, letter, ids,
      ...(insertions !== undefined && { insertions: insertions.map(({ beforeId, ids }) => ({ beforeId, ids })) }),
      ...(order !== undefined && { order }), ...(coverIds !== undefined && { coverIds }),
      ...(blockIds !== undefined && { blockIds }), ...(excludeIds !== undefined && { excludeIds }), ...confirmation };
  }
  const { sourceTopicId, localTopicId, backupTopicId, letter, ids, approval, confirm } = value;
  const approving = operation === 'organizeapprove';
  if (Object.keys(value).length !== (approving ? 7 : 5) || !forumId(sourceTopicId) || !forumId(localTopicId) ||
      !forumId(backupTopicId) || localTopicId === 1 || backupTopicId === 1 || localTopicId === sourceTopicId ||
      typeof letter !== 'string' || !/^[A-Z]$/.test(letter) || !Array.isArray(ids) ||
      !ids.length || ids.length > mirrorLimit || !ids.every(forumId) || new Set(ids).size !== ids.length) return null;
  const confirmation = approving ? mirrorInput('mirrorapprove', { approval, confirm }) : {};
  if (!confirmation) return null;
  return { sourceTopicId, localTopicId, backupTopicId, letter, ids, ...confirmation };
}
