/*
 * Nodi, the OmniBase mascot: the logo's triangle as a small creature. The top node is the head, the two lower
 * nodes are the feet. How each mood moves is in styles.css (.nodi).
 */
(() => {
  'use strict';

  // H head, L/R feet, B body. E and F are the eyes, left open so the background shows; asleep, E closes and G opens,
  // which turns each eye into a lying line.
  const ROWS = [
    '....HHHHH....',
    '...HHHHHHH...',
    '..HHHHHHHHH..',
    '.HHHHHHHHHHH.',
    '.HHEHHHHHEHH.',
    '.HGFGHHHGFGH.',
    '.HHHHHHHHHHH.',
    '..HHHHHHHHH..',
    '...BBBBBBB...',
    '..BBBBBBBBB..',
    '.LLBBBBBBBRR.',
    'LLLLBBBBBRRRR',
    '.LL.......RR.',
  ];

  /** Outline of all pixels with one letter, one rectangle per run so no seams show between pixels */
  function shape(letter) {
    return ROWS.map((row, y) =>
      [...row.matchAll(new RegExp(`${letter}+`, 'g'))].map((run) => `M${run.index} ${y}h${run[0].length}v1h-${run[0].length}z`).join('')
    ).join('');
  }

  const [head, left, right, body, lid, cheeks] = ['H', 'L', 'R', 'B', 'E', 'G'].map(shape);
  const node = (name, d) => `<path d="${d}"/><path class="nodi-light nodi-light-${name}" d="${d}"/>`;
  const BODY = `<path class="nodi-body" d="${body}"/>${node('left', left)}${node('right', right)}`
    + `<g class="nodi-head"><path d="${head}"/><path class="nodi-cheeks" d="${cheeks}"/>`
    + `<path class="nodi-light nodi-light-head" d="${head}${cheeks}"/><path class="nodi-lid" d="${lid}"/></g>`;

  /**
   * @param {'idle'|'think'|'saved'} mood It sleeps in every mood while the app cannot be reached (body.is-offline)
   * @param {number} pixel Size of one of its 13x13 pixels
   */
  window.nodi = (mood, pixel) =>
    `<svg class="nodi nodi-${mood}" viewBox="0 0 13 13" width="${13 * pixel}" height="${13 * pixel}" aria-hidden="true">${BODY}</svg>`;
})();
