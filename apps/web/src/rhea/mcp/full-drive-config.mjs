import { fullDriveLinks } from './drive-link.mjs';
import { configuration } from './security.mjs';

export function mobileDriveConfiguration(env) {
  if (env.RHEA_FULL_DRIVE !== 'true' || env.RHEA_MCP_TENANT_ONLY === 'true' ||
      !/^[A-Za-z0-9_-]{43,128}$/.test(env.RHEA_COOKIE_KEY ?? '')) return null;
  const common = configuration(env);
  const clientId = env.RHEA_FULL_DRIVE_CLIENT_ID;
  const clientSecret = env.RHEA_FULL_DRIVE_CLIENT_SECRET;
  if (!common || typeof clientId !== 'string' || !/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(clientId) ||
      clientId === env.RHEA_GOOGLE_CLIENT_ID || typeof clientSecret !== 'string' || !clientSecret ||
      /\s/.test(clientSecret)) return null;
  const google = { clientId, clientSecret };
  return { ...google, links: fullDriveLinks({ ...common, persistent: true, google }) };
}
