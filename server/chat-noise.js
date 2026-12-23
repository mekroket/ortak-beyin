'use strict';

/**
 * Removes chat-site UI text that ends up in captured messages: icon-font
 * ligature names (Gemini renders buttons as "content_copy", "thumb_up", ...)
 * and button labels such as "Copy" / "Düzenle".
 *
 * The browser extension carries the same lists (extension/content.js,
 * UI_ICON_TOKENS / UI_BUTTON_LABELS); a test keeps them in step.
 */

const { stripChatMarkup, toolCallText } = require('./chat-markup');

// Icon names that are never ordinary prose: removed wherever they stand alone on a line.
const UI_ICON_TOKENS = [
  'content_copy', 'copy_all', 'thumb_up', 'thumb_down', 'thumb_up_off_alt', 'thumb_down_off_alt',
  'more_horiz', 'more_vert', 'volume_up', 'volume_off', 'expand_more', 'expand_less',
  'keyboard_arrow_down', 'keyboard_arrow_up', 'keyboard_arrow_right', 'keyboard_arrow_left',
  'chevron_right', 'chevron_left', 'arrow_drop_down', 'arrow_drop_up', 'arrow_upward', 'arrow_downward',
  'open_in_new', 'edit_note', 'edit_square', 'mode_edit', 'play_arrow', 'stop_circle', 'pause_circle',
  'add_photo_alternate', 'attach_file', 'drive_file_rename_outline', 'content_paste', 'file_download',
  'file_copy', 'library_add', 'fact_check', 'travel_explore', 'auto_awesome', 'spark_icon',
  'google_plus_reshare', 'ios_share', 'share_reviews', 'outlined_flag', 'flag_2', 'report_problem',
];

// Words that are also normal text: removed only in a run of UI lines at the start or end of a message.
const UI_BUTTON_LABELS = [
  'edit', 'refresh', 'share', 'delete', 'check', 'done', 'close', 'flag', 'download', 'upload',
  'mic', 'stop', 'pause', 'replay', 'redo', 'undo', 'autorenew', 'sync', 'report', 'tune', 'speaker',
  'copy', 'copy code', 'copied!', 'copied', 'retry', 'regenerate', 'show code', 'show thinking', 'show drafts',
  'good response', 'bad response', 'read aloud', 'more options', 'edit message', 'edit prompt',
  'kopyala', 'kodu kopyala', 'kopyalandı', 'düzenle', 'sil', 'paylaş', 'yeniden dene', 'yeniden oluştur',
  'kodu göster', 'düşünme sürecini göster', 'taslakları göster', 'iyi yanıt', 'kötü yanıt', 'sesli oku',
  'diğer seçenekler', 'istemi düzenle',
];

const ICON_SET = new Set(UI_ICON_TOKENS);
const LABEL_SET = new Set(UI_BUTTON_LABELS);

function normLine(line) {
  return String(line || '').trim().toLocaleLowerCase('tr');
}

/**
 * @param {string} text
 * @param {{ extraNoise?: Iterable<string> }} [options]
 *   extraNoise: exact texts of buttons/icons read from the page; removed anywhere.
 * @returns {string}
 */
function stripUiNoise(text, { extraNoise = [] } = {}) {
  const extra = new Set();
  for (const t of extraNoise) {
    const n = normLine(t);
    if (n) extra.add(n);
  }
  const isHardNoise = (n) => ICON_SET.has(n) || extra.has(n);
  const isSoftNoise = (n) => isHardNoise(n) || LABEL_SET.has(n);

  let lines = String(text || '').split(/\r?\n/);

  // A run of UI lines at either edge goes when it holds an icon name or at
  // least two labels ("content_copy" + "edit", "Kopyala" + "Düzenle");
  // a lone ordinary word such as "edit" at the end of a message stays.
  const trimEdge = (arr) => {
    let end = arr.length;
    let count = 0;
    let hasHard = false;
    while (end > 0) {
      const n = normLine(arr[end - 1]);
      if (n === '') { end -= 1; continue; }
      if (!isSoftNoise(n)) break;
      count += 1;
      if (isHardNoise(n)) hasHard = true;
      end -= 1;
    }
    return (hasHard || count >= 2) ? arr.slice(0, end) : arr;
  };
  lines = trimEdge(lines);
  lines = trimEdge(lines.slice().reverse()).reverse();

  // Icon names left in the middle (e.g. a code block's copy button)
  lines = lines.filter((line) => !isHardNoise(normLine(line)));

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * What is kept of a captured chat message. What the user typed only loses button texts;
 * an answer also loses the site's own layout code.
 */
function cleanChatMessage(text, role) {
  if (role === 'user' || role === 'human') return stripUiNoise(text);
  const call = toolCallText(text);
  return call === null ? stripUiNoise(stripChatMarkup(text)) : call;
}

module.exports = { cleanChatMessage, stripUiNoise, UI_ICON_TOKENS, UI_BUTTON_LABELS };
