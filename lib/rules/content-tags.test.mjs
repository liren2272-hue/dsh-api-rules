/**
 * content-tags.mjs 单测：正文引用标签泄漏清洗。
 * 运行：node --test lib/rules/content-tags.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { stripContentTags, ContentTagBuffer } from './content-tags.mjs'

function drain(frames) {
  const buf = new ContentTagBuffer()
  let out = ''
  for (const f of frames) out += buf.consume(f).text
  out += buf.finish()
  return out
}

test('剥掉真实泄漏形态', () => {
  const s = '<act tokens="0" type="text">m01988</act> 三层架构现在清楚了。'
  assert.equal(stripContentTags(s), '三层架构现在清楚了。')
})

test('开头的空行被收掉', () => {
  const s = '\n<act tokens="0" type="text">m01903</act>\n正文'
  assert.equal(stripContentTags(s), '正文')
})

test('落单开标签也剥掉（含引用号）', () => {
  assert.equal(stripContentTags('<act tokens="0" type="text">m01996 正文'), '正文')
})

test('正常正文零改动', () => {
  for (const s of ['正常回答。', '使用 <div> 标签', 'action 字段', 'act 这个词', '<active> 组件', 'a<b']) {
    assert.equal(stripContentTags(s), s)
  }
})

test('跨帧切分：标签被劈开也能剥掉', () => {
  const out = drain(['<act tokens="0" ty', 'pe="text">m01988</act>', ' 正文内容'])
  assert.equal(out.trim(), '正文内容')
})

test('跨帧切分：逐字符到达也能剥掉', () => {
  const out = drain([...'x<act tokens="0" type="text">m01988</act>y'])
  assert.equal(out, 'xy')
})

test('正常长文本逐字符不被吞', () => {
  const src = '这是一段正常正文，包含 act 与 <div> 与 a<b。'
  assert.equal(drain([...src]), src)
})

test('多行正文里标签只删自己', () => {
  const s = '第一段。\n<act tokens="0" type="text">m01952</act>\n第二段。'
  assert.equal(stripContentTags(s), '第一段。\n第二段。')
})

test('正文中出现的 <act 但不是标签形态（属性超长）不被误删', () => {
  const s = '<act ' + 'x'.repeat(300) + '>'
  assert.equal(stripContentTags(s), s)
})

test('Markdown 空行与 <act 字面量不被误伤', () => {
  for (const s of [
    '# 标题\n\n正文 <act 这个词\n\n| a | b |\n|---|---|\n| 1 | 2 |',
    '使用 `<act>` 作为占位符示例',
    '```js\nif (a < b) {}\n```',
  ]) {
    assert.equal(stripContentTags(s), s)
  }
})

test('无属性但紧跟引用号的落单标签也剥掉', () => {
  assert.equal(stripContentTags('<act>m01988 正文'), '正文')
})
