// Run once per identity on a trusted terminal. No network or database access.
const { randomBytes, randomUUID, createHash } = require('node:crypto');
if (!process.stdout.isTTY) throw Error('Use a private interactive terminal');
const accessKey = 'ops_' + randomBytes(32).toString('hex');
const keyHash = createHash('sha256').update(accessKey).digest('hex');
console.log('New staff ID', randomUUID());
console.log('D1 key_hash', keyHash);
console.log('Private access key for the staff password manager', accessKey);
