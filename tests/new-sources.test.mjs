import test from 'node:test';
import assert from 'node:assert/strict';
import { getLegacyStreams } from '../src/addons/wiospor/legacy-sources.mjs';

test('WioSpor legacy streams include new sources with strict channel isolation', async () => {
  const bein1 = {
    id: 'mor_1',
    name: '🟣 Mor Spor 1',
    groupKey: 'GROUP_MOR',
    standardTitle: 'beIN Sports 1',
    aliases: ['beinsports1', 'bein1', 'beinsport1', 'mor spor 1']
  };

  const streams = await getLegacyStreams(bein1);
  assert.ok(Array.isArray(streams), 'streams must be array');
  assert.ok(streams.length > 0, 'beIN Sports 1 should find streams');

  // Verify sources present
  const sourceNames = streams.map(s => s.name);
  console.log('beIN 1 stream sources:', [...new Set(sourceNames)]);

  // Verify STRICT ISOLATION: No S Sport, Tivibu, Sky, or unrelated leagues in beIN 1
  for (const s of streams) {
    const title = (s.title || '').toLowerCase();
    const url = (s.url || '').toLowerCase();
    assert.doesNotMatch(title, /s sport|tivibu|exxen|smart spor|cbs/i, `beIN 1 must not contain foreign brand in title: ${s.title}`);
    assert.doesNotMatch(url, /ssport|tivibu|smartspor/i, `beIN 1 must not contain foreign brand in URL: ${s.url}`);
  }
});

test('WioSpor legacy streams isolates S Sport from CBS and beIN', async () => {
  const ssport1 = {
    id: 'mavi_1',
    name: '🔵 Mavi Spor 1',
    groupKey: 'GROUP_MAVI',
    standardTitle: 'S Sport',
    aliases: ['ssport', 'ssport1', 's sport 1', 's sport', 'mavi spor 1']
  };

  const streams = await getLegacyStreams(ssport1);
  for (const s of streams) {
    const title = (s.title || '').toLowerCase();
    assert.doesNotMatch(title, /cbs|cbssn|alkass|bein|tivibu/i, `S Sport must not contain CBS, Al Kass or beIN: ${s.title}`);
  }
});
