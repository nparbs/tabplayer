// Converts Songsterr songs, exports GP7 and re-imports the result, and checks
// that played bars (repeats expanded) line up with video sync points.
//
// Runs against bundled offline fixtures by default so Songsterr 403 blocks never
// make the check flaky. Pass `--live` or explicit song ids to fetch live data:
//   node test/convert.test.mjs             (offline fixtures, reliable)
//   node test/convert.test.mjs --live      (live Songsterr API)
//   node test/convert.test.mjs 27 269      (specific live Songsterr songs)
import * as alphaTab from '@coderline/alphatab';
import { fetchSongsterr } from '../server.js';
import { songsterrToScore, playbackBarOrder } from '../public/songsterr.js';

const args = process.argv.slice(2);
const live = args.includes('--live') || args.some(a => /^\d+$/.test(a));
const liveIds = args.filter(a => /^\d+$/.test(a));

let failed = 0;
const notes = s => s.tracks.reduce((n, t) => n + t.staves[0].bars.reduce((a, b) => a + b.voices.reduce((c, v) => c + v.beats.reduce((d, bt) => d + bt.notes.length, 0), 0), 0), 0);

function check(label, fn) {
  try {
    const msg = fn();
    console.log(`OK   ${label}${msg ? `: ${msg}` : ''}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${label}: ${e.stack || e}`);
  }
}

function makeBar(frets, extra = {}) {
  return {
    voices: [{
      beats: frets.map(f => ({
        type: 4,
        duration: [1, 4],
        notes: Array.isArray(f) ? f : [{ fret: f, string: 5 }],
      })),
    }],
    ...extra,
  };
}

function offlineFixtures() {
  return [
    {
      id: 'fixture-rock',
      meta: {
        title: 'Offline Riff',
        artist: 'Fixture Band',
        revisionId: 102,
        prevRevisionId: 101,
        tracks: [{ instrumentId: 30 }, { instrumentId: 34 }, { instrumentId: 1024 }],
      },
      tracks: [
        {
          name: 'Lead Guitar',
          instrumentId: 30,
          strings: 6,
          frets: 24,
          tuning: [64, 59, 55, 50, 45, 40],
          capo: 2,
          automations: { tempo: [{ measure: 0, position: 0, bpm: 128 }, { measure: 2, position: 0, bpm: 136 }] },
          measures: [
            makeBar([0, 3, 5, 3], { repeatStart: true }),
            makeBar([0, 3, 6, 5], { repeat: 2 }),
            makeBar([7, 7, 5, 3]),
            makeBar([0, 0, 0, 0]),
          ],
        },
        {
          name: 'Picked Bass',
          instrumentId: 34,
          strings: 4,
          frets: 24,
          tuning: [43, 38, 33, 28],
          measures: [
            makeBar([0, 0, 3, 3]),
            makeBar([0, 0, 5, 5]),
            makeBar([7, 7, 5, 3]),
            makeBar([0, 0, 0, 0]),
          ],
        },
        {
          name: 'Drums',
          instrumentId: 1024,
          measures: [
            makeBar([[{ fret: 36, string: 0 }], [{ fret: 38, string: 1 }], [{ fret: 36, string: 0 }], [{ fret: 38, string: 1 }]]),
            makeBar([[{ fret: 36, string: 0 }], [{ fret: 38, string: 1 }], [{ fret: 36, string: 0 }], [{ fret: 38, string: 1 }]]),
            makeBar([[{ fret: 36, string: 0 }], [{ fret: 38, string: 1 }], [{ fret: 36, string: 0 }], [{ fret: 38, string: 1 }]]),
            makeBar([[{ fret: 36, string: 0 }], [{ fret: 38, string: 1 }], [{ fret: 36, string: 0 }], [{ fret: 38, string: 1 }]]),
          ],
        },
      ],
      // 4 bars with bars 0-1 repeated 2x = 6 played bars
      videos: [{ feature: 'original', label: 'Fixture video', videoId: 'dQw4w9WgXcQ', points: [0, 1.88, 3.75, 5.63, 7.5, 9.26] }],
    },
    {
      id: 'fixture-alt-endings',
      meta: {
        title: 'Alternate Endings Study',
        artist: 'Fixture Band',
        revisionId: 201,
        tracks: [{ instrumentId: 25 }],
      },
      tracks: [
        {
          name: 'Acoustic',
          instrumentId: 25,
          strings: 6,
          tuning: [64, 59, 55, 50, 45, 40],
          measures: [
            makeBar([0, 2, 2, 0], { repeatStart: true }),
            makeBar([3, 2, 0, 0], { alternateEnding: [1], repeat: 2 }),
            makeBar([5, 3, 2, 0], { alternateEnding: [2] }),
            makeBar([0, 0, 0, 0]),
          ],
        },
      ],
      // Expanded playback: 0, 1, 0, 2, 3 = 5 played bars
      videos: [{ feature: 'original', label: 'Fixture acoustic', videoId: 'dQw4w9WgXcQ', points: [0, 2, 4, 6, 8] }],
    },
  ];
}

function verifySong(id, { meta, tracks, videos }) {
  let score;
  check(`${id} ${meta.artist} - ${meta.title}`, () => {
    score = songsterrToScore(alphaTab, meta, tracks);
    const bytes = new alphaTab.exporter.Gp7Exporter().export(score, new alphaTab.Settings());
    const back = alphaTab.importer.ScoreLoader.loadScoreFromBytes(bytes, new alphaTab.Settings());
    const ok = back.masterBars.length === score.masterBars.length && back.tracks.length === score.tracks.length && notes(back) === notes(score);
    const summary = `${score.tracks.length} tracks, ${score.masterBars.length} bars, ${notes(score)} notes, tempo ${score.tempo}, gp ${bytes.length} bytes; reimport ${back.tracks.length}/${back.masterBars.length}/${notes(back)}`;
    if (!ok) throw new Error(summary);
    return summary;
  });
  if (!score) return;
  const original = videos.find(v => v.feature === 'original') || videos[0];
  if (original) {
    check(`${id} video sync`, () => {
      const played = playbackBarOrder(alphaTab, score).length;
      const msg = `${played} played bars, ${original.points.length} points (${original.label}, ${videos.length} videos)`;
      if (Math.abs(played - original.points.length) > 2) throw new Error(msg);
      return msg;
    });
  }
}

if (!live) {
  for (const fixture of offlineFixtures()) {
    verifySong(fixture.id, fixture);
  }
} else {
  const ids = liveIds.length ? liveIds : ['27', '269', '37', '431', '12', '447'];
  for (const id of ids) {
    let data;
    try {
      data = await fetchSongsterr(id);
    } catch (e) {
      failed++;
      console.log(`FAIL ${id}: ${e.stack}`);
      continue;
    }
    verifySong(id, data);
  }

  const OLD_SONG = '269';
  try {
    const latest = await fetchSongsterr(OLD_SONG);
    const prev = latest.meta.prevRevisionId;
    const old = await fetchSongsterr(OLD_SONG, { revision: prev });
    check(`${OLD_SONG} older revision ${prev}`, () => {
      if (old.meta.revisionId !== prev) throw new Error(`got revision ${old.meta.revisionId}`);
      const score = songsterrToScore(alphaTab, old.meta, old.tracks);
      return `${score.tracks.length} tracks, ${score.masterBars.length} bars`;
    });
  } catch (e) {
    failed++;
    console.log(`FAIL older revision: ${e.stack}`);
  }
}

process.exit(failed ? 1 : 0);
