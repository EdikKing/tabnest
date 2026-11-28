import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { registerHooks } from 'node:module'
import { compactRecords, equalRecords, mergeRecords, parseFile } from '../src/background/webdav-merge.ts'
import type { DavRecord, Records } from '../src/webdav-model.ts'

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) return next(specifier + '.ts', context)
    return next(specifier, context)
  },
})
const { mergeDavLibrary } = await import('../src/background/webdav-association.ts')
hooks.deregister()

const alpha = randomUUID()
const beta = randomUUID()
const groupId = randomUUID()
const libraryId = randomUUID()
const commit = randomUUID()
const record = (id: string, title: string, groupId: string | null = null): DavRecord => ({
  id, kind: 'tab', fields: { title, url: 'https://example.test/', order: 0, groupId },
})
const group = (title: string, color: 'blue' | 'red' = 'blue'): DavRecord => ({
  id: groupId, kind: 'group', fields: { title, color, order: 0 },
})
const removed = { id: randomUUID(), at: 100, expires: 200 }

test('first merge keeps distinct UUIDs and exposes disagreement for the same UUID', () => {
  const a = record(alpha, '相同网址')
  const b = record(beta, '相同网址')
  const separate = mergeRecords({}, { [alpha]: a }, { [beta]: b }, {})
  assert.deepEqual(separate.records, { [alpha]: a, [beta]: b })
  assert.deepEqual(separate.conflicts, [])
  assert.equal(mergeRecords({}, { [alpha]: a }, { [alpha]: record(alpha, '改名') }, {}).conflicts[0].field, 'record')
})

test('different fields merge and stale conflict decisions cannot silently overwrite a third edit', () => {
  const original = { [groupId]: group('之前') }
  const local = { [groupId]: group('本机') }
  const merged = mergeRecords(original, local, { [groupId]: group('之前', 'red') }, {})
  assert.deepEqual(merged.records[groupId], group('本机', 'red'))
  const cloud = { [groupId]: group('云端') }
  const [conflict] = mergeRecords(original, local, cloud, {}).conflicts
  assert.equal(conflict.field, 'title')
  const selection = { [conflict.key]: { signature: conflict.signature, use: 'local' as const } }
  assert.equal(mergeRecords(original, local, cloud, selection).conflicts.length, 0)
  assert.equal(mergeRecords(original, local, { [groupId]: group('云端再次更改') }, selection).conflicts.length, 1)
})

test('only a deletion marker removes an existing UUID and expired markers retain their identity', () => {
  const a = record(alpha, '原始内容')
  const deleted = { ...a, removed }
  assert.deepEqual(mergeRecords({ [alpha]: a }, {}, { [alpha]: a }, {}).records[alpha], a)
  assert.equal(mergeRecords({ [alpha]: a }, { [alpha]: deleted }, { [alpha]: record(alpha, '更新') }, {}).conflicts.length, 1)
  const compacted = compactRecords({ [alpha]: deleted }, 201)
  assert.equal(compacted[alpha]?.fields, undefined)
  assert.deepEqual(compacted[alpha]?.removed, removed)
})

test('merges concurrent deletions of the same tab without a record conflict', () => {
  const page = { id: alpha, kind: 'tab' as const, fields: { title: '页', url: 'https://example.test/', order: 7, groupId: null } }
  const local = { ...page, fields: { ...page.fields, order: 8 }, removed: { id: randomUUID(), at: 120, expires: 240 } }
  const cloud = { ...page, fields: { ...page.fields, order: 9 }, removed: { id: randomUUID(), at: 100, expires: 260 } }
  const updated = mergeDavLibrary({ [alpha]: page }, { [alpha]: local }, { [alpha]: cloud }, {})
  assert.deepEqual(updated.conflicts, [])
  assert.deepEqual(updated.records[alpha], cloud)

  const compactedCloud = compactRecords({ [alpha]: { ...cloud, removed: { ...cloud.removed, expires: 200 } } }, 201)
  const retained = mergeDavLibrary({ [alpha]: page }, { [alpha]: local }, compactedCloud, {})
  assert.deepEqual(retained.conflicts, [])
  assert.deepEqual(retained.records[alpha], local)

  const equalDeadline = { ...local, removed: { ...local.removed, expires: cloud.removed.expires } }
  const tied = mergeDavLibrary({ [alpha]: page }, { [alpha]: equalDeadline }, { [alpha]: cloud }, {})
  assert.deepEqual(tied.conflicts, [])
  assert.deepEqual(tied.records[alpha], cloud)
})

test('confirming group deletion still retains a concurrently added member', () => {
  const parent = group('组')
  const local = { [groupId]: { ...parent, removed } }
  const cloud = { [groupId]: parent, [alpha]: record(alpha, '新增', groupId) }
  const base = { [groupId]: parent }
  const [conflict] = mergeRecords(base, local, cloud, {}).conflicts
  assert.equal(conflict.field, 'members')
  const choice = { [conflict.key]: { signature: conflict.signature, use: 'local' as const } }
  const accepted = mergeRecords(base, local, cloud, choice)
  assert.deepEqual(accepted.conflicts, [])
  assert.deepEqual(accepted.records[alpha], record(alpha, '新增'))
  assert.deepEqual(accepted.records[groupId]?.removed, removed)
})

test('rejects unsupported files and unsafe or orphaned records', () => {
  assert.throws(() => parseFile(JSON.stringify({ version: 2 })))
  const file = { version: 1, libraryId, commit, records: { [alpha]: record(alpha, '页', groupId) } }
  assert.throws(() => parseFile(JSON.stringify(file)), /归属/)
  assert.doesNotThrow(() => parseFile(JSON.stringify({ ...file, records: { [alpha]: record(alpha, '页') } })))
})

const duplicateGroup = randomUUID()
const unique = randomUUID()
const groupOnCloud = group('项目')
const groupOnDevice = { ...group('项目', 'red'), id: duplicateGroup }
const uniqueTab: DavRecord = { id: unique, kind: 'tab', fields: {
  title: '只在 B 上保存', url: 'https://example.test/b', order: 1, groupId: duplicateGroup,
} }
const onDevice: Records = { [duplicateGroup]: groupOnDevice, [beta]: record(beta, '另一标题', duplicateGroup), [unique]: uniqueTab }
const onCloud: Records = { [groupId]: groupOnCloud, [alpha]: record(alpha, '已有标题', groupId) }

test('sync joins same-name groups by cloud ID, carries every distinct URL, and confirms a pending merge without reviving retired IDs', () => {
  const joined = mergeDavLibrary({}, onDevice, onCloud, {})
  assert.deepEqual(joined.conflicts, [])
  assert.deepEqual(joined.records[groupId], groupOnCloud)
  assert.equal(joined.records[duplicateGroup]?.mergedInto, groupId)
  assert.equal(joined.records[beta]?.mergedInto, alpha)
  assert.equal(joined.records[unique]?.kind === 'tab' && joined.records[unique]?.fields?.groupId, groupId)
  const received = parseFile(JSON.stringify({ version: 2, libraryId, commit, records: joined.records }))
  const afterAck = mergeDavLibrary(received.records, joined.staged, received.records, {})
  assert.deepEqual(afterAck.conflicts, [])
  assert.ok(equalRecords(afterAck.records, received.records))
})

test('already uploaded duplicates consolidate, and an offline member is moved to the surviving group', () => {
  const old = { ...onCloud, ...onDevice }
  const joined = mergeDavLibrary(old, old, old, {})
  const retiredGroup = [groupId, duplicateGroup].find((id) => joined.records[id]?.mergedInto)!
  const newId = randomUUID()
  const newest: DavRecord = { id: newId, kind: 'tab', fields: {
    title: '离线新增', order: 2, url: 'https://example.test/new', groupId: retiredGroup,
  } }
  const caughtUp = mergeDavLibrary(old, { ...old, [newId]: newest }, joined.records, {})
  assert.deepEqual(caughtUp.conflicts, [])
  const carried = caughtUp.records[newId]
  assert.equal(carried?.kind === 'tab' && carried.fields?.groupId, joined.records[retiredGroup]?.mergedInto)
  assert.equal(caughtUp.records[retiredGroup]?.mergedInto, joined.records[retiredGroup]?.mergedInto)
})

test('an offline edit to a consolidated record asks before it changes the surviving record', () => {
  const joined = mergeDavLibrary({}, onDevice, onCloud, {})
  const edited: Records = { ...onDevice, [beta]: record(beta, '离线重新命名', duplicateGroup) }
  const [conflict] = mergeDavLibrary(onDevice, edited, joined.records, {}).conflicts
  assert.equal(conflict.field, 'merged')
  const kept = mergeDavLibrary(onDevice, edited, joined.records, {
    [conflict.key]: { signature: conflict.signature, use: 'local' },
  })
  assert.deepEqual(kept.conflicts, [])
  assert.equal(kept.records[alpha]?.fields?.title, '离线重新命名')
  assert.equal(kept.records[beta]?.mergedInto, alpha)
})

test('one URL survives across different groups and ungrouped records without combining the groups', () => {
  const renamed = { ...group('另一个项目'), id: duplicateGroup }
  const localId = randomUUID()
  const cloudId = randomUUID()
  const a = { ...onCloud, [cloudId]: record(cloudId, '未分组云端') }
  const b = { ...onDevice, [duplicateGroup]: renamed, [localId]: record(localId, '未分组本机') }
  const joined = mergeDavLibrary({}, b, a, {})
  assert.equal(joined.records[duplicateGroup]?.mergedInto, undefined)
  assert.equal(joined.records[groupId]?.mergedInto, undefined)
  assert.equal(joined.records[beta]?.mergedInto, alpha)
  assert.equal(joined.records[localId]?.mergedInto, alpha)
  assert.equal(joined.records[cloudId]?.mergedInto, alpha)
  assert.equal(joined.records[unique]?.mergedInto, undefined)
})

test('a grouped copy takes priority over an ungrouped cloud record and retains older merged IDs', () => {
  const loose = record(alpha, '云端未分组')
  const historical = randomUUID()
  const old = { [alpha]: loose, [historical]: { ...record(historical, '先前已合并'), mergedInto: alpha } }
  const joined = mergeDavLibrary(old, { ...old, ...onDevice }, old, {})
  assert.equal(joined.records[alpha]?.mergedInto, beta)
  assert.equal(joined.records[historical]?.mergedInto, beta)
  assert.deepEqual(joined.records[beta], onDevice[beta])
  const file = parseFile(JSON.stringify({ version: 2, libraryId, commit, records: joined.records }))
  assert.ok(equalRecords(mergeDavLibrary(file.records, joined.staged, file.records, {}).records, file.records))
})

test('rejects an alias cycle and stops version 1 from carrying consolidation records', () => {
  const records = mergeDavLibrary({}, onDevice, onCloud, {}).records
  assert.throws(() => parseFile(JSON.stringify({ version: 1, libraryId, commit, records })), /合并记录/)
  const cycle = { [groupId]: { ...groupOnCloud, mergedInto: duplicateGroup }, [duplicateGroup]: records[duplicateGroup] }
  assert.throws(() => parseFile(JSON.stringify({ version: 2, libraryId, commit, records: cycle })), /合并记录/)
})
