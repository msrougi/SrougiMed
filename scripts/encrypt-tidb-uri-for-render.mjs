// One-time handoff: log only RSA-OAEP ciphertext for the Render cutover.
// The private key is kept outside this repository and never reaches Actions.
import { publicEncrypt, constants } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { cutoverUri } from './tidb-cutover-target.mjs';

const uri = process.env.TARGET_DATABASE_URL;
if (!uri) throw Error('TARGET_DATABASE_URL_MISSING');
const target = new URL(uri);
if (target.protocol !== 'mysql:' || target.hostname !== 'gateway01.us-west-2.prod.aws.tidbcloud.com' ||
    target.pathname !== '/srougimed' || !target.username || !target.password) throw Error('UNEXPECTED_TARGET');

const key = readFileSync(new URL('../.github/tidb-render-handoff-public.pem', import.meta.url));
const encrypted = publicEncrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(cutoverUri(uri)));
console.log('ENCRYPTED_TIDB_URI=' + encrypted.toString('base64'));
