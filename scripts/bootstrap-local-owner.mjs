import { sql } from './local-tools.mjs'

const [user, ...extra] = process.argv.slice(2)
if (extra.length || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(user ?? '')) {
  throw new Error('Usage: npm run owner:bootstrap:local -- <verified Auth user UUID>')
}
sql(`select teambrief_private.bootstrap_owner('${user}'::uuid);`)
console.log('Local Owner configured.')
