import { irisRequest } from '../../../src/rhea/iris/server.mjs';

export const onRequest = ({ request, data, env }) => irisRequest(request, {
  sub: data.cloudflareAccess?.JWT?.payload?.sub,
  secret: env.RHEA_COOKIE_KEY,
  galleries: env.RHEA_IRIS_GALLERIES,
  protectedDomains: env.RHEA_IRIS_PROTECTED_DOMAINS,
  danbooruRead: env.RHEA_IRIS_DANBOORU_READ,
  danbooruUserId: env.RHEA_IRIS_DANBOORU_USER_ID,
  danbooruFavorites: env.RHEA_IRIS_DANBOORU_FAVORITES,
  sauceKey: env.RHEA_SAUCENAO_KEY,
});
