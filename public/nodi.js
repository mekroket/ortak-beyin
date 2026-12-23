/*
 * Nodi, the OmniBase mascot: the logo's triangle as a small creature. The top node is the head, the two lower
 * nodes are the feet. A mood picks its face and what it carries; how each mood moves is in styles.css (.nodi).
 */
(() => {
  'use strict';

  /** Pixels ("X") of a small drawing placed at x, y; one rectangle per run, so no seams show between pixels */
  const px = (x, y, ...rows) => rows.map((row, i) =>
    [...row.matchAll(/X+/g)].map((run) => `M${x + run.index} ${y + i}h${run[0].length}v1h-${run[0].length}z`).join('')
  ).join('');
  const path = (cls, d) => `<path class="nodi-${cls}" d="${d}"/>`;

  // The body fills a 13x13 grid; drawings around it may reach outside
  const HEAD = px(1, 0, '...XXXXX...', '..XXXXXXX..', '.XXXXXXXXX.', 'XXXXXXXXXXX', 'XXXXXXXXXXX', 'XXXXXXXXXXX', 'XXXXXXXXXXX', '.XXXXXXXXX.');
  const BODY = px(2, 8, '.XXXXXXX.', 'XXXXXXXXX', '.XXXXXXX.', '..XXXXX..');
  const LEFT = px(0, 10, '.XX.', 'XXXX', '.XX.');
  const RIGHT = px(9, 10, '.XX.', 'XXXX', '.XX.');

  const both = (y, ...rows) => px(2, y, ...rows) + px(8, y, ...rows);
  const EYES = {
    open: both(4, '.X.', '.X.'),
    closed: both(5, 'XXX'),
    happy: both(3, '.X.', 'X.X'),
    wide: px(3, 4, 'XX', 'XX') + px(8, 4, 'XX', 'XX'),
    squeezed: px(2, 3, 'X..', '.X.', 'X..') + px(8, 3, '..X', '.X.', '..X'),
    wink: px(2, 3, '.X.', '.X.') + px(8, 4, 'XXX'),
  };
  const MOUTHS = {
    smile: px(5, 6, 'XXX', '.X.'),
    frown: px(5, 7, 'XXX'),
    talk: px(6, 6, 'X', 'X'),
  };
  const HEART = ['.X.X.', 'XXXXX', '.XXX.', '..X..'];

  // face: drawn on the head and moving with it; extra: around the body
  const MOODS = {
    idle: { eyes: 'open' },
    think: { eyes: 'open' },
    talk: { eyes: 'open', mouth: 'talk' },
    wave: { eyes: 'happy', mouth: 'smile' },
    saved: { eyes: 'happy', mouth: 'smile' },
    wink: { eyes: 'wink', mouth: 'smile' },
    love: { eyes: 'happy', extra: path('accent nodi-rise', px(11, -4, ...HEART)) },
    ask: { eyes: 'wide', extra: path('accent nodi-hop', px(6, -5, 'X', 'X', 'X', '.', 'X')) },
    search: { eyes: 'open', face: path('accent nodi-glass', px(7, 3, '.XXX....', 'X...X...', 'X...X...', '.XXX....', '....X...', '.....XX.')) },
    oops: { eyes: 'open', mouth: 'frown', extra: path('blue nodi-drip', px(13, 1, 'X', 'X')) },
    party: {
      eyes: 'happy',
      mouth: 'smile',
      face: path('accent', px(4, -3, '..X..', '.XXX.', 'XXXXX')),
      // One colour for each AI whose memory it looks after
      extra: path('green nodi-confetti', px(-2, -4, 'X.......X', '....X....')) + path('blue nodi-confetti nodi-late', px(3, -4, '........X', 'X........'))
        + path('accent nodi-confetti nodi-later', px(-1, -5, 'X............X')),
    },
    dizzy: { eyes: 'squeezed', mouth: 'talk' },
    sleep: {},
  };

  const node = (name, d) => `<path d="${d}"/><path class="nodi-light nodi-light-${name}" d="${d}"/>`;

  /**
   * @param {string} mood One of MOODS. In every mood it falls asleep while the app cannot be reached (body.is-offline).
   * @param {number} pixel Size of one of its 13x13 pixels
   */
  window.nodi = (mood, pixel) => {
    const { eyes, mouth, face = '', extra = '' } = MOODS[mood];
    return `<svg class="nodi nodi-${mood}" viewBox="0 0 13 13" width="${13 * pixel}" height="${13 * pixel}" aria-hidden="true">`
      + path('body', BODY) + node('left', LEFT) + `<g class="nodi-right">${node('right', RIGHT)}</g>`
      + `<g class="nodi-head">${node('head', HEAD)}`
      + `<g class="nodi-awake">${eyes ? path('eyes', EYES[eyes]) : ''}${mouth ? path('mouth', MOUTHS[mouth]) : ''}${face}</g>`
      + `<g class="nodi-asleep">${path('eyes', EYES.closed)}</g></g>`
      + `<g class="nodi-awake">${extra}</g>`
      + `<g class="nodi-asleep">${path('zed', px(12, -3, 'XXXX', '..X.', '.X..', 'XXXX'))}</g></svg>`;
  };
})();
