// Creates a user entry for the hosted version:  node make-user.js alice
'use strict';
const crypto = require('crypto');
const readline = require('readline');
const name = (process.argv[2] || '').trim().toLowerCase();
if (!/^[a-z0-9._-]{2,40}$/.test(name)) {
  console.log('Usage: node make-user.js <username>   (letters, digits, . _ -)');
  process.exit(1);
}
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
rl.question('Password (min 12 characters): ', (pw) => {
  rl.close();
  if (pw.length < 12) { console.log('Password is too short.'); process.exit(1); }
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64);
  console.log('\nAdd this to RCP_USERS (separate several users with ;):\n');
  console.log(`${name}=scrypt$${salt.toString('hex')}$${hash.toString('hex')}`);
});
