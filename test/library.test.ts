import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { test } from 'node:test';
import { libraryAction, ReadingLibrary } from '../annotation-server/src/library.ts';

function directory() {
  mkdirSync('meta/library-tests', { recursive: true });
  return mkdtempSync('meta/library-tests/run-');
}

const article = { page: '/ai/evaluation/', title: '评估与评测' };
const next = { page: '/ai/ai-safety/', title: 'AI 安全与对齐' };
const read = { action: 'read', ...article, progress: 85, position: 0.72, offset: -480 } as const;

test('阅读进度独立于最近位置，阅读日去重，重启后保留收藏，各账号互相隔离', () => {
  const dir = directory();
  const library = new ReadingLibrary(dir);
  library.apply(1, read);
  library.apply(1, { action: 'save', ...article });
  const savedAt = library.list(1)[0]!.savedAt;
  assert.ok(savedAt);
  library.apply(1, { action: 'save', ...article });
  library.apply(1, { ...read, position: 0.1, progress: 20 });
  library.apply(2, { ...read, progress: 30 });
  assert.deepEqual(library.saved(2), []);
  assert.deepEqual(library.saved(1), [article.page]);
  const [record] = library.list(1);
  assert.equal(record!.progress, 85);
  assert.equal(record!.position, 0.1);
  assert.equal(record!.savedAt, savedAt);
  assert.equal(record!.days.length, 1);
  assert.equal(library.list(2)[0]!.progress, 30);
  library.close();
  const reopened = new ReadingLibrary(dir);
  assert.deepEqual(reopened.list(1), [record]);
  reopened.apply(1, { action: 'unsave', page: article.page });
  assert.deepEqual(reopened.list(1), [{ ...record, savedAt: null }]);
  reopened.close();
});

test('删除单篇历史和全部历史均保留收藏，取消收藏移除空记录', () => {
  const library = new ReadingLibrary(directory());
  library.apply(1, { action: 'save', ...article });
  const onlyBookmark = library.list(1);
  library.apply(1, read);
  library.apply(1, { ...read, ...next });
  library.apply(2, read);
  library.apply(1, { action: 'remove', page: article.page });
  assert.deepEqual(library.list(1).filter(row => row.page === article.page), onlyBookmark);
  assert.ok(library.list(1).find(row => row.page === next.page)?.readAt);
  library.apply(1, read);
  library.apply(1, { action: 'clear' });
  assert.deepEqual(library.list(1), onlyBookmark);
  assert.equal(library.list(2).length, 1);
  library.apply(1, { action: 'unsave', page: article.page });
  assert.deepEqual(library.list(1), []);
  library.close();
});

test('不同阅读日按时间排序，重复日期只统计一次', () => {
  const library = new ReadingLibrary(directory());
  library.apply(1, { ...read, offset: -840 });
  library.apply(1, { ...read, offset: 600 });
  library.apply(1, { ...read, offset: -840 });
  const days = library.list(1)[0]!.days;
  assert.equal(days.length, 2);
  assert.ok(days[0]! < days[1]!);
  library.close();
});

test('拒绝外部地址、非文章页、超长标题、伪造身份和无效阅读数据', () => {
  assert.deepEqual(libraryAction.parse(read), read);
  for (const page of ['/', '/account/', '/404/', '//example.org/', '/search/', '/a/../', '/ai/?q=1', '/ai/#a']) {
    assert.equal(libraryAction.safeParse({ ...read, page }).success, false);
  }
  for (const patch of [{ progress: 101 }, { progress: -1 }, { position: 2 }, { offset: 800 },
    { title: '读'.repeat(301) }, { githubId: 2 }, { owner: 2 }, { readAt: new Date().toISOString() }]) {
    assert.equal(libraryAction.safeParse({ ...read, ...patch }).success, false);
  }
  assert.equal(libraryAction.safeParse({ action: 'clear', page: article.page }).success, false);
});
