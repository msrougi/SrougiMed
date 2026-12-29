// Preserve the failed partial copy in /srougimed and use a fresh database.
export const cutoverDatabase = 'srougimed_cutover_20261228_retry2';

export function cutoverUri(uri) {
  if (!uri) throw Error('TARGET_DATABASE_URL_MISSING');
  const url = new URL(uri);
  if (url.protocol !== 'mysql:' || url.hostname !== 'gateway01.us-west-2.prod.aws.tidbcloud.com' ||
      url.pathname !== '/srougimed' || !url.username || !url.password) throw Error('UNEXPECTED_TARGET');
  url.pathname = '/' + cutoverDatabase;
  return url.toString();
}

