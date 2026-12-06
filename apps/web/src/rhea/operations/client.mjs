import { apiPath } from '../host.mjs';
import { operationPayload } from './contract.mjs';

export async function operationsRequest({ query, command, signal } = {}) {
  const params = new URLSearchParams(query);
  const endpoint = apiPath('operations') + (params.size ? '?' + params : '');
  const response = await fetch(endpoint, {
    method: command ? 'POST' : 'GET', cache: 'no-store', redirect: 'manual', credentials: 'same-origin', signal,
    ...(command && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(command) }),
  });
  const data = operationPayload(await response.json().catch(() => null), command ? undefined : (query ?? {}), command);
  if (!response.ok || !data || data.error) throw new Error(data?.error ?? 'unavailable');
  return data;
}
