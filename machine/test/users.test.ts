import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findUser } from '../src/users.ts';

const PASSWD = `root:x:0:0:root:/root:/bin/sh
bin:x:1:1:bin:/bin:/sbin/nologin
# a comment
redis:x:999:1000:redis:/home/redis:/bin/false
1234:x:55:66::/home/number:/bin/sh
nohome:x:70:70:::/bin/sh
`;
const GROUP = `root:x:0:root
bin:x:1:root,bin,daemon
wheel:x:10:root
redis:x:1000:
data:x:33:redis,nohome
`;

const find = (user: string) => findUser(user, PASSWD, GROUP);

test('users as in Docker', () => {
  assert.deepEqual(find(''), { uid: 0, gid: 0, groups: [0, 0, 1, 10], home: '/root' });
  assert.deepEqual(find('redis'), { uid: 999, gid: 1000, groups: [1000, 33], home: '/home/redis' });
  assert.deepEqual(find('999'), find('redis'));
  assert.deepEqual(find('redis:bin'), { uid: 999, gid: 1, groups: [1], home: '/home/redis' });
  assert.deepEqual(find('redis:4711'), { uid: 999, gid: 4711, groups: [4711], home: '/home/redis' });
  assert.deepEqual(find('5000'), { uid: 5000, gid: 0, groups: [0], home: '/' });
  assert.deepEqual(find('1234').uid, 55, 'a name wins over a number');
  assert.equal(find('nohome').home, '/');
  assert.throws(() => find('nobody'), /unable to find user nobody: no matching entries in passwd file/);
  assert.throws(() => find('root:nobody'), /unable to find group nobody/);
  assert.deepEqual(findUser('0', '', ''), { uid: 0, gid: 0, groups: [0], home: '/' });
  assert.deepEqual(findUser('redis', PASSWD, GROUP, ['10', 'data']).groups, [1000, 33, 10, 33]);
  assert.throws(() => findUser('redis', PASSWD, GROUP, ['nobody']), /Unable to find group nobody: no matching entries in group file/);
});
