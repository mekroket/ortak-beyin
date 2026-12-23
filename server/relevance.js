'use strict';

/**
 * Decides whether a stored record is really about the user's prompt. Adding the wrong
 * memory costs tokens and misleads the AI, so when in doubt nothing is added.
 */
const { toTurkishLower } = require('./intelligence');

const FOLD = { ı: 'i', ş: 's', ğ: 'g', ü: 'u', ö: 'o', ç: 'c', â: 'a', î: 'i', û: 'u' };

/** Lower case without Turkish accents: people often type "odeme" for "ödeme" */
function fold(text) {
  return toTurkishLower(String(text || '')).replace(/[ışğüöçâîû]/g, (c) => FOLD[c]).replace(/i\u0307/g, 'i');
}

// Words that say what to do, not what it is about
const GENERIC_WORDS = new Set((
  'merhaba selam nasilsin tesekkur tesekkurler tamam evet hayir lutfen yardim hello thanks please okay '
  + 'yap yapin yapma yapalim yapar yaz yazdir ver al ac kapat sil ekle ekleme kur indir yukle bak bakalim bul getir tut koy '
  + 'anlat nedir hakkinda ilgili detay detayli detaylar bilgi bilgiler bana beni bunu bunun bunlar bunlari sunu sunun buna boyle soyle nasil neden '
  + 'niye hangi kadar uzere simdi sonra once daha cok biraz hepsi hepsini tum tumunu her sey seyi seyler olarak icin ile veya '
  + 'gibi ama fakat ancak yani cunku eger degil var yok olsun olan olur oldu olmus edelim istiyorum isterim lazim gerek '
  + 'gerekiyor konu konuda konusunda benim senin bizim sizin veri veriler sohbet sohbeti sohbetini sohbetler sohbetleri konusma '
  + 'konusmayi konustuk gecmis ozet ozeti not notu notlar notlari yeni eski iyi kotu buyuk kucuk ayni baska diger burada '
  + 'burdaki buradaki surada orada proje projeyi projede projeler sistem sistemi sisteme sistemde uygulama uygulamayi '
  + 'uygulamada kullanici kullanicilar dosya dosyalar dosyayi sayfa ekran buton hata hatayi hatasi sorun kod kodu test testler '
  + 'devam bitir incele kontrol revize '
  + 'kac para gitmek gelmek almak almayi dusunuyorum nerede zaman gun hafta haftalik yil bugun yarin dun '
  + 'main master branch commit push pull merge repo git github deploy dal fix add remove update delete run build create make '
  + 'show check start stop continue proceed send the and for with that this from what how why can you your are not all new'
).split(' '));

// The same, for longer verbs that come with many endings (gönder, gönderir misin, göndereyim...)
const GENERIC_STEMS = [
  'gonder', 'duzelt', 'duzenle', 'guncelle', 'kaldir', 'degistir', 'calistir', 'baslat', 'durdur', 'tamamla', 'hazirla',
  'olustur', 'goster', 'acikla', 'listele', 'ozetle', 'hatirla', 'kaydet', 'birlestir', 'yayinla', 'ekleye', 'yapabil',
  'yapiyor', 'istiyor', 'ogren', 'tasarim', 'gemini', 'chatgpt', 'claude',
];

function isGeneric(word) {
  return GENERIC_WORDS.has(word) || GENERIC_STEMS.some((stem) => word.startsWith(stem));
}

/** The distinct words of a text that say what it is about */
function topicWords(text) {
  // An ending after an apostrophe is not a word of its own (Gemini'deki, Katar'a)
  const words = fold(text).replace(/(?<=[\p{L}\p{N}])['’]\p{L}+/gu, '').match(/[\p{L}\p{N}]+/gu) || [];
  return Array.from(new Set(words.filter((w) => w.length >= 3 && !/^\d{1,3}$/.test(w) && !isGeneric(w))));
}

/** A shorter form that still matches when the Turkish ending differs (planı -> plan) */
function stemOf(word) {
  if (word.length >= 6) return word.slice(0, -2);
  return word.length === 5 ? word.slice(0, 4) : word;
}

/** Text prepared so that ` word` finds only the start of a word, never the middle of one */
function searchable(text) {
  return ` ${fold(text).replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
}

function countHits(words, text) {
  const hay = searchable(text);
  let exact = 0;
  let stem = 0;
  for (const word of words) {
    if (hay.includes(` ${word}`)) exact += 1;
    else if (stemOf(word).length >= 4 && hay.includes(` ${stemOf(word)}`)) stem += 1;
  }
  return { exact, stem, distinct: exact + stem, total: exact + stem * 0.7 };
}

/**
 * True when a record with this title and text is about the prompt's words.
 * One shared word is only enough when the prompt is short and the word is in the title.
 */
function isRelevant(words, title, text = '') {
  if (words.length === 0) return false;
  const titleHits = countHits(words, title);
  const inTitle = titleHits.distinct;
  const inAll = countHits(words, `${title}\n${text}`).distinct;
  const titleWords = topicWords(title);
  const titleShare = titleWords.length > 0 ? inTitle / titleWords.length : 0;
  const promptShare = inAll / Math.min(words.length, 12);
  if (words.length <= 3 && titleHits.exact >= 1) return true;
  if (inAll < 2) return false;
  return (inTitle >= 2 && titleShare >= 0.5) || promptShare >= (titleHits.exact > 0 ? 0.34 : 0.45);
}

const RECALL_NOUN = /(?<!\p{L})(sohbet|konusma|konustu|konusmus|yazisma|gecmis|chat|conversation|history)\p{L}*/u;
const RECALL_VERB = /(?<!\p{L})(getir|hatirla(?!t)|ozetle|bul(?!un)|goster|neydi|ne konus|ne demis|neler konus|recall|remember|summari[sz]e|show|find)\p{L}*/u;
const FROM_AI = /(?<!\p{L})(gemini|chatgpt|gpt|claude)['’]?(den|dan|de|da|deki|daki|ten|tan|te|ta|teki|taki)(?!\p{L})/u;

/**
 * Whether the user asks to bring back an old chat ("Gemini'deki Katar sohbetini getir").
 * Naming an AI or the word "özet" alone is not such a request.
 * @returns {{ isRecall: boolean, source: string }}
 */
function detectRecall(prompt) {
  for (const sentence of fold(prompt).split(/[.!?;\n]+/)) {
    if (!RECALL_VERB.test(sentence) || !(RECALL_NOUN.test(sentence) || FROM_AI.test(sentence))) continue;
    const ai = (sentence.match(/(?<!\p{L})(gemini|chatgpt|gpt|claude)/u) || [])[1];
    return { isRecall: true, source: ai === 'gpt' ? 'chatgpt' : (ai || 'all') };
  }
  return { isRecall: false, source: 'all' };
}

module.exports = { fold, topicWords, countHits, isRelevant, detectRecall };
