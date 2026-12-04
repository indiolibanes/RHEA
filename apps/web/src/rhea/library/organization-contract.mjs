import { forumId, forumLetter, forumPageSize } from './forum-contract.mjs';
import { mirrorLimit, mirrorInput } from './mirror-contract.mjs';
import { validMalCover } from './catalog-caption-contract.mjs';

export const organizationOperations = Object.freeze({
  organizepreview: 'mirrorpreview', organizeapprove: 'mirrorapprove',
  organizenext: 'mirrornext', organizestatus: 'mirrorstatus',
  rebuildpreview: 'mirrorpreview', rebuildapprove: 'mirrorapprove',
  rebuildnext: 'mirrornext', rebuildstatus: 'mirrorstatus', rebuildaudit: 'mirroraudit',
});

export const isOrganizationOperation = operation => Object.hasOwn(organizationOperations, operation);
export const isRebuildOperation = operation => isOrganizationOperation(operation) && operation.startsWith('rebuild');
// Technical bounds of one reconstruction plan. Every layer (client, bridge, adapter, journal) derives from these.
// rebuildLimit: combined publications (current letter + selected Requests files) in a single plan.
// rebuildIntakeLimit: Requests files in a legacy insertion plan. rebuildIntakeScan: Requests messages read, newest first,
// to reach the oldest selected file; a deeper file is refused with an explicit scan-budget message.
export const rebuildLimit = 1800;
export const rebuildLetterPageLimit = Math.ceil(rebuildLimit / forumPageSize) + 1;
export const rebuildIntakeLimit = 60;
export const rebuildIntakeScan = forumPageSize * 60;
export const rebuildPublicationLimit = rebuildLimit * 2;
// Each source post can contribute a file name and a sheet with an image URL, plus space for the plan IDs.
export const rebuildRequestLimit = rebuildLimit * 5600 + 16_384;
export const rebuildResponseLimit = rebuildRequestLimit + 16_384;
export const rebuildDeadline = 90_000;
// Journal budget: a plan with two destinations records at most two copies per publication. Measured at about
// 136 bytes per copy on the 243-publication fixture; 320 leaves room for retries, deferrals and cooldown records.
export const rebuildJournalBytesPerCopy = 320;
export const rebuildJournalLimit = rebuildRequestLimit + rebuildPublicationLimit * 2 * rebuildJournalBytesPerCopy;

// Inserted covers use stable plan IDs so the same approval and receipts can be restored after a restart.
export function insertedCovers(order, excludeIds, publications) {
  const reserved = new Set([...order, ...(excludeIds ?? [])]);
  const covers = new Map();
  let id = 2_147_483_647;
  for (const item of publications ?? []) {
    if (item.kind !== 'insert') continue;
    while (reserved.has(id)) id--;
    covers.set(item.id, { ...item, id: id-- });
  }
  return covers;
}

function validPublications(items, included) {
  if (!Array.isArray(items) || !items.length || items.length > rebuildPublicationLimit) return false;
  const used = new Set();
  for (const item of items) {
    if (!item || !included.has(item.id) || typeof item.text !== 'string' || !item.text.trim()) return false;
    const key = item.id + ':' + (item.kind === 'name' ? 'name' : 'sheet');
    if (used.has(key)) return false;
    used.add(key);
    if (item.kind === 'name') {
      if (Object.keys(item).length !== 3 || item.text.length > 512 || /[\p{Cc}\u2028\u2029]/u.test(item.text)) return false;
    } else if (!['sheet', 'insert'].includes(item.kind) || item.text.length > 1024 ||
        /[\x00-\x09\x0b-\x1f\x7f]/u.test(item.text) ||
        !Number.isInteger(item.bold) || item.bold < 1 || !item.text.startsWith(' [', item.bold) ||
        Object.keys(item).length !== (item.url === undefined ? 4 : 5) ||
        (item.url !== undefined && (item.kind !== 'insert' || !validMalCover(item.url)))) return false;
  }
  return true;
}

export function organizationInput(operation, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (isRebuildOperation(operation)) {
    const { currentTopicId, sourceTopicId, replacementTopicId, backupTopicId, beforeId, letter, ids, insertions, order,
      coverIds, blockIds, excludeIds, publications, useCurrentTopic, repairOfTopicId, approval, confirm } = value;
    const approving = operation === 'rebuildapprove';
    if (Object.keys(value).length !== (approving ? 8 : 6) + Number(insertions !== undefined) + Number(order !== undefined) +
        Number(backupTopicId !== undefined) + Number(useCurrentTopic !== undefined) + Number(coverIds !== undefined) + Number(blockIds !== undefined) +
        Number(excludeIds !== undefined) + Number(publications !== undefined) + Number(repairOfTopicId !== undefined) ||
        ![sourceTopicId, replacementTopicId].every(forumId) ||
        !(forumId(currentTopicId) || (currentTopicId === null && order !== undefined && ids?.length && excludeIds === undefined)) ||
        (useCurrentTopic !== undefined && (useCurrentTopic !== true || currentTopicId !== null || backupTopicId === undefined)) ||
        (operation === 'rebuildaudit' && (order === undefined || backupTopicId !== undefined || repairOfTopicId !== undefined)) ||
        (repairOfTopicId !== undefined && (!forumId(repairOfTopicId) || repairOfTopicId === 1 || order === undefined ||
          backupTopicId !== undefined || [sourceTopicId, currentTopicId, replacementTopicId].includes(repairOfTopicId))) ||
        currentTopicId === 1 || replacementTopicId === 1 || (backupTopicId !== undefined && (!forumId(backupTopicId) || backupTopicId === 1)) ||
        new Set([currentTopicId, sourceTopicId, replacementTopicId]).size !== 3 ||
        (beforeId !== null && !forumId(beforeId)) || !forumLetter(letter) ||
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
      if (publications !== undefined && !validPublications(publications, included)) return null;
    } else if (coverIds !== undefined || blockIds !== undefined || excludeIds !== undefined || publications !== undefined) return null;
    if (insertions !== undefined) {
      if (beforeId !== null || !Array.isArray(insertions) || insertions.length < 2 || insertions.length > ids.length ||
          insertions.some(slot => !slot || Object.keys(slot).length !== 2 ||
            (slot.beforeId !== null && !forumId(slot.beforeId)) ||
            !Array.isArray(slot.ids) || !slot.ids.length || slot.ids.length > ids.length ||
            !slot.ids.every(forumId)) || new Set(insertions.map(slot => slot.beforeId)).size !== insertions.length ||
          JSON.stringify(insertions.flatMap(slot => slot.ids)) !== JSON.stringify(ids)) return null;
    }
    const confirmation = approving ? mirrorInput('mirrorapprove', { approval, confirm }) : {};
    return confirmation && { currentTopicId, sourceTopicId, replacementTopicId, ...(backupTopicId !== undefined && { backupTopicId }), beforeId, letter, ids, ...(useCurrentTopic && { useCurrentTopic }),
      ...(insertions !== undefined && { insertions: insertions.map(({ beforeId, ids }) => ({ beforeId, ids })) }),
      ...(order !== undefined && { order }), ...(coverIds !== undefined && { coverIds }),
      ...(blockIds !== undefined && { blockIds }), ...(excludeIds !== undefined && { excludeIds }),
      ...(publications !== undefined && { publications }), ...(repairOfTopicId !== undefined && { repairOfTopicId }), ...confirmation };
  }
  const { sourceTopicId, localTopicId, backupTopicId, letter, ids, approval, confirm } = value;
  const approving = operation === 'organizeapprove';
  if (Object.keys(value).length !== (approving ? 7 : 5) || !forumId(sourceTopicId) || !forumId(localTopicId) ||
      !forumId(backupTopicId) || localTopicId === 1 || backupTopicId === 1 || localTopicId === sourceTopicId ||
      !forumLetter(letter) || !Array.isArray(ids) ||
      !ids.length || ids.length > mirrorLimit || !ids.every(forumId) || new Set(ids).size !== ids.length) return null;
  const confirmation = approving ? mirrorInput('mirrorapprove', { approval, confirm }) : {};
  if (!confirmation) return null;
  return { sourceTopicId, localTopicId, backupTopicId, letter, ids, ...confirmation };
}
