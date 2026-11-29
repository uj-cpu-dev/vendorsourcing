/**
 * The SSE frame parser.
 *
 * Run with:  npm run test   (node --experimental-strip-types)
 *
 * These cases are all about TCP not respecting message boundaries. The happy
 * path works no matter how you write the parser; the split cases are the ones
 * that produce a job progress bar that freezes at 40% in production and is
 * perfect on localhost.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseFrames } from '../src/sse-parse.ts';

describe('parseFrames', () => {
  test('reads a complete frame', () => {
    const { frames, rest } = parseFrames('event: progress\ndata: {"done":3}\n\n');
    assert.equal(frames.length, 1);
    assert.equal(frames[0]!.event, 'progress');
    assert.deepEqual(JSON.parse(frames[0]!.data), { done: 3 });
    assert.equal(rest, '');
  });

  test('reads several frames from one chunk', () => {
    const { frames } = parseFrames(
      'event: progress\ndata: {"done":1}\n\nevent: progress\ndata: {"done":2}\n\n');
    assert.deepEqual(frames.map((f) => JSON.parse(f.data).done), [1, 2]);
  });

  test('holds back a frame split mid-JSON', () => {
    // The exact failure this parser exists to prevent.
    const first = parseFrames('event: progress\ndata: {"done":3,"tot');
    assert.equal(first.frames.length, 0, 'must not emit half an object');
    assert.equal(first.rest, 'event: progress\ndata: {"done":3,"tot');

    const second = parseFrames(first.rest + 'al":10}\n\n');
    assert.equal(second.frames.length, 1);
    assert.deepEqual(JSON.parse(second.frames[0]!.data), { done: 3, total: 10 });
    assert.equal(second.rest, '');
  });

  test('holds back a frame split between its own lines', () => {
    const first = parseFrames('event: done\n');
    assert.equal(first.frames.length, 0);
    const second = parseFrames(first.rest + 'data: {"status":"complete"}\n\n');
    assert.equal(second.frames[0]!.event, 'done');
  });

  test('a complete frame followed by a partial one emits exactly one', () => {
    const { frames, rest } = parseFrames(
      'event: progress\ndata: {"done":1}\n\nevent: progress\ndata: {"do');
    assert.equal(frames.length, 1);
    assert.equal(rest, 'event: progress\ndata: {"do');
  });

  test('defaults to "message" when no event line is present', () => {
    const { frames } = parseFrames('data: {"x":1}\n\n');
    assert.equal(frames[0]!.event, 'message');
  });

  test('ignores keep-alive comments and blank padding', () => {
    const { frames } = parseFrames(': keep-alive\n\nevent: done\ndata: {"ok":true}\n\n');
    assert.equal(frames.length, 1, 'a comment frame carries no data and is dropped');
    assert.equal(frames[0]!.event, 'done');
  });

  test('joins multi-line data payloads', () => {
    const { frames } = parseFrames('event: x\ndata: {"a":1,\ndata: "b":2}\n\n');
    assert.deepEqual(JSON.parse(frames[0]!.data), { a: 1, b: 2 });
  });

  test('a byte-at-a-time stream still yields exactly one frame', () => {
    // Pathological, but it is the strongest statement of the invariant.
    const wire = 'event: progress\ndata: {"done":7,"total":9}\n\n';
    let buffer = '';
    const collected: string[] = [];
    for (const ch of wire) {
      buffer += ch;
      const { frames, rest } = parseFrames(buffer);
      buffer = rest;
      for (const f of frames) collected.push(f.data);
    }
    assert.equal(collected.length, 1);
    assert.deepEqual(JSON.parse(collected[0]!), { done: 7, total: 9 });
  });
});
