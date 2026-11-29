/**
 * Nuvio eklentisi: PowerSinema (m3u liste kaynagi)
 * ==========================================================================================
 * Kaynak: https://raw.githubusercontent.com/GitLatte/patr0n/refs/heads/site/lists/power-sinema.m3u
 *
 * Liste yapisinin ozelligi: her girinin oynatici adresi zaten IMDb kimligini tasir:
 *   https://ha.vixolity.com/vs/<imdbId>/     (film; 6 giri /mm/ olarak yazilmis, ayni sunucu)
 * Ayrica Vixolity sunucusu dizi bolumlerini de destekler:
 *   https://ha.vixolity.com/vs/<imdbId>/s<sezon>/e<bolum>
 *
 * Eslestirme stratejisi (kaynak karisikligini onler):
 *   - Baslik benzerligi KULLANILMAZ. M3U adreslerinden cikarilan IMDb kimligi ile
 *     istenen kimlik birebir karsilastirilir. Yanlis eslesen kaynak diye bir durum yoktur.
 *   - /mm/ adresleri manifest olarak 404 verdigi icin /vs/ olarak duzeltilir.
 *   - Ardindan HLS8 master playlist cekilir: coklu kalite (variant) + tr/en ses ve
 *     altyazi izleri (#EXT-X-MEDIA) ayristirilir.
 *
 * NUVIO SOZLESMESI: module.exports = { getStreams }
 *   getStreams(id, mediaType, season, episode) -> Promise<[{name,title,url,quality,size,headers,subtitles}]>
 *
 * Hermes uyumlulugu: yalnizca ES5 + Promise zinciri; Buffer/atob yok; tum hatalar
 * yakalanir ve bos dizi ile sonlanir.
 */

var M3U_URL = 'https://raw.githubusercontent.com/GitLatte/patr0n/refs/heads/site/lists/power-sinema.m3u';
var MANIFEST_HOST = 'https://ha.vixolity.com';
var USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
var PLAY_REFERER = 'https://pl.vixolity.com/';
var TMDB_API_KEY = '439c478a771f35c05022f9feabcca01c';
var TMDB_BASE_URL = 'https://api.themoviedb.org/3';
var CINEMETA_URL = 'https://v3-cinemeta.strem.io/meta/';

// Liste onbellegi (30 dakika): 2.4 MB'lik liste her istekte yeniden indirilmez.
var LIST_TTL_MS = 30 * 60 * 1000;
var _listCache = { at: 0, map: null, count: 0 };

var DQ = String.fromCharCode(34);   // cift tirnak
var NL = String.fromCharCode(10);
var CR = String.fromCharCode(13);

function toInt(v) {
  var n = parseInt(String(v), 10);
  return isNaN(n) ? 0 : n;
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

// ==========================================================================================
// 1) HTTP yardimcilari
// ==========================================================================================

function httpGet(url, options, attemptNo) {
  var opts = options || {};
  var n = attemptNo || 0;
  return fetch(url, {
    method: 'GET',
    headers: {
      'User-Agent': opts.userAgent || USER_AGENT,
      'Accept': opts.accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
      'Cache-Control': 'no-cache',
      'Referer': opts.referer || PLAY_REFERER,
    },
  }).then(function (res) {
    return res.text().then(function (body) {
      return { status: res.status, body: body };
    });
  }).catch(function (err) {
    if (n < 2) {
      return sleep(600 * (n + 1)).then(function () { return httpGet(url, opts, n + 1); });
    }
    throw err;
  });
}

// ==========================================================================================
// 2) M3U liste indir + IMDb kimligi haritasina cevir
// ==========================================================================================

/** URL satirindan vixolity IMDb kimligini cikarir (cift bolu ve /mm/ toleransli). */
function extractImdbFromUrl(url) {
  var re = new RegExp('vixolity[.]com[/](?:vs|mm)[/]+(tt[0-9]+)', 'i');
  var m = re.exec(String(url || ''));
  return m ? m[1] : null;
}

/** Liste adresini /vs/ manifest adresine normalizasyon eder. */
function normalizeManifestUrl(url) {
  var u = String(url || '').trim();
  if (!u) return '';
  u = u.replace('//' + '/', '//').replace(/([^:])\/{2,}/g, '$1/'); // /vs//tt -> /vs/tt
  u = u.replace(/vixolity[.]com[/]mm[/]/i, 'vixolity.com/vs/');    // /mm/ -> /vs/
  u = u.replace(/[/]+$/, '');                                      // sondaki bolu isaretleri
  return u;
}

/** Bir #EXTINF satirinin gorunen basligini ayristirir (attrs="...",BASLIK duzeni). */
function parseExtInfTitle(line) {
  var marker = DQ + ','; // attrlar cift tirnakla biter, baslik virgulden sonra gelir
  var idx = line.lastIndexOf(marker);
  if (idx === -1) {
    var plain = line.split(',');
    return (plain[plain.length - 1] || '').trim();
  }
  return line.substring(idx + 2).trim();
}

/**
 * M3U metnini IMDb haritasina cevirir: { tt123: { title, logo, group } }
 * Aynı IMDb birden fazla kez varsa ilk girisi korunur (ayni icerikte tek net kaynak).
 */
function buildImdbMap(text) {
  var map = {};
  var count = 0;
  var lines = String(text).split(CR).join(NL).split(NL);
  var pending = null;
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (!line) continue;
    if (line.indexOf('#EXTINF') === 0) {
      pending = { title: parseExtInfTitle(line), logo: '', group: '' };
      var logoM = new RegExp('tvg-logo[=][' + DQ + ']([^' + DQ + ']*)[' + DQ + ']', 'i').exec(line);
      if (logoM) pending.logo = logoM[1];
      var groupM = new RegExp('group-title[=][' + DQ + ']([^' + DQ + ']*)[' + DQ + ']', 'i').exec(line);
      if (groupM) pending.group = groupM[1];
      continue;
    }
    if (line.charAt(0) === '#') continue;
    if (pending) {
      var imdb = extractImdbFromUrl(line);
      if (imdb && !map[imdb]) {
        map[imdb] = { title: pending.title, logo: pending.logo, group: pending.group, url: normalizeManifestUrl(line) };
        count++;
      }
      pending = null;
    }
  }
  return { map: map, count: count };
}

/** Listeyi (onbellekli) yukler; hata olursa bos harita doner (akis sadece yedek URL ile denenir). */
function loadList() {
  var now = Date.now();
  if (_listCache.map && (now - _listCache.at) < LIST_TTL_MS) {
    return Promise.resolve(_listCache.map);
  }
  return httpGet(M3U_URL, { accept: '*/*', userAgent: 'Nuvio/1.0' }).then(function (res) {
    if (res.status !== 200 || !res.body || res.body.indexOf('#EXTM3U') === -1) {
      throw new Error('M3U liste HTTP ' + res.status);
    }
    var built = buildImdbMap(res.body);
    _listCache = { at: now, map: built.map, count: built.count };
    return _listCache.map;
  }).catch(function (err) {
    // Eski onbellek varsa taze konumdaki hata goz ardi edilir.
    if (_listCache.map) return _listCache.map;
    throw err;
  });
}

// ==========================================================================================
// 3) Master playlist ayristirma
// ==========================================================================================

function parseAttributeList(str) {
  var out = {};
  var re = new RegExp('([A-Z0-9-]+)[=]([' + DQ + '][^' + DQ + ']*[' + DQ + ']|[^,]*)', 'g');
  var m;
  while ((m = re.exec(str)) !== null) {
    var val = m[2];
    if (val.charAt(0) === DQ && val.charAt(val.length - 1) === DQ) {
      val = val.substring(1, val.length - 1);
    }
    out[m[1]] = val;
  }
  return out;
}

function resolveUrl(base, rel) {
  if (!rel) return rel;
  if (rel.indexOf('http://') === 0 || rel.indexOf('https://') === 0) return rel;
  if (rel.indexOf('//') === 0) return 'https:' + rel;
  if (rel.charAt(0) === '/') {
    var slash = base.indexOf('/', base.indexOf('://') + 3);
    return (slash === -1 ? base : base.substring(0, slash)) + rel;
  }
  var cut = base.lastIndexOf('/');
  return base.substring(0, cut + 1) + rel;
}

/** Master playlist'i ayristirir: variantlar (kalite) + SUBTITLES/AUDIO izleri. */
function parseMasterPlaylist(url, text) {
  var result = { isMaster: false, isMedia: false, variants: [], subtitles: [], audio: [] };
  if (!text) return result;
  var lines = String(text).split(CR).join(NL).split(NL);
  var pending = null;
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (!line) continue;
    if (line.indexOf('#EXT-X-STREAM-INF:') === 0) {
      pending = parseAttributeList(line.substring(line.indexOf(':') + 1));
      continue;
    }
    if (line.indexOf('#EXT-X-MEDIA:') === 0) {
      var a = parseAttributeList(line.substring(line.indexOf(':') + 1));
      var track = {
        type: a.TYPE,
        name: a.NAME || null,
        lang: a.LANGUAGE || 'tr',
        label: a.NAME || a.LANGUAGE || 'Iz',
        url: a.URI ? resolveUrl(url, a.URI) : null,
      };
      if (track.type === 'SUBTITLES' || track.type === 'CLOSED-CAPTIONS') result.subtitles.push(track);
      else if (track.type === 'AUDIO') result.audio.push(track);
      continue;
    }
    if (line.indexOf('#EXTINF') === 0) { result.isMedia = true; continue; }
    if (line.charAt(0) === '#') continue;
    if (pending) {
      var resParts = pending.RESOLUTION ? pending.RESOLUTION.split('x') : [];
      result.variants.push({
        url: resolveUrl(url, line),
        bandwidth: toInt(pending.BANDWIDTH),
        resolution: pending.RESOLUTION || null,
        height: resParts[1] ? toInt(resParts[1]) : null,
      });
      pending = null;
    }
  }
  result.isMaster = result.variants.length > 0;
  result.variants.sort(function (a, b) { return (b.height || 0) - (a.height || 0); });
  return result;
}

// ==========================================================================================
// 4) TMDB / Cinemeta kimlik cozumleme
// ==========================================================================================

/** TMDB kimligini IMDb kimligine cevirir (film: detay, dizi: external_ids). */
function tmdbToImdb(id, mediaType) {
  var type = mediaType === 'movie' ? 'movie' : 'tv';
  var endpoint = type === 'tv' ? (type + '/' + id + '/external_ids') : (type + '/' + id);
  var url = TMDB_BASE_URL + '/' + endpoint + '?api_key=' + TMDB_API_KEY + '&language=tr-TR';
  return httpGet(url, { accept: 'application/json' }).then(function (r) {
    if (r.status !== 200) throw new Error('TMDB HTTP ' + r.status + ': ' + id);
    var j = JSON.parse(r.body);
    if (!j.imdb_id) throw new Error('TMDB imdb_id yok: ' + id);
    return j.imdb_id;
  });
}

/** Istenen kimligi IMDb kimligine indirger (zaten tt ise dokunmaz). */
function toImdbId(id, mediaType) {
  var sid = String(id || '').trim();
  if (sid.indexOf('tt') === 0 && /^tt[0-9]+$/.test(sid)) return Promise.resolve(sid);
  var m = /^tt([0-9]+)/.exec(sid);
  if (m) return Promise.resolve('tt' + m[1]);
  return tmdbToImdb(sid, mediaType);
}

// ==========================================================================================
// 5) Manifest cozumleme -> Nuvio akislari
// ==========================================================================================

function pad2(n) { return n < 10 ? '0' + n : String(n); }

/** Bir manifest adresini ceker ve master/media playlist olarak ayristirir. */
function resolveManifest(manifestUrl) {
  return httpGet(manifestUrl, {
    accept: 'application/vnd.apple.mpegurl,application/x-mpegURL,*/*',
  }).then(function (res) {
    if (res.status !== 200) {
      return { manifest: manifestUrl, status: res.status, pl: null, error: 'HTTP ' + res.status };
    }
    var pl = parseMasterPlaylist(manifestUrl, res.body);
    if (!pl.isMaster && !pl.isMedia) {
      return { manifest: manifestUrl, status: res.status, pl: null, error: 'Playlist ayristirilamadi' };
    }
    return { manifest: manifestUrl, status: res.status, pl: pl, error: null };
  }).catch(function (err) {
    return { manifest: manifestUrl, status: 0, pl: null, error: err && err.message ? err.message : String(err) };
  });
}

/** Cozumlenen manifesti Nuvio akisina cevirir (master URL doner: oynatici kalite + ses secimi yapsin). */
function infoToStream(info, mediaTitle) {
  var pl = info.pl;
  var quality = 'HLS';
  var url = info.manifest;
  if (pl && pl.isMaster) {
    var top = pl.variants[0];
    if (top && top.height) quality = top.height + 'p';
    else quality = 'auto';
  }
  var subs = [];
  if (pl) {
    for (var s = 0; s < pl.subtitles.length; s++) {
      var st = pl.subtitles[s];
      if (st.url) subs.push({ url: st.url, lang: st.lang || 'tr', label: st.label || 'Altyazi' });
    }
  }
  return {
    name: '⌜ PowerSinema ⌟ | Vixolity | ' + quality,
    title: mediaTitle || 'PowerSinema',
    url: url,
    quality: quality,
    size: 'Unknown',
    headers: {
      'User-Agent': USER_AGENT,
      'Referer': PLAY_REFERER,
    },
    subtitles: subs,
  };
}

/**
 * TMDB/IMDB kimligini PowerSinema akislara cevirir.
 * Eslestirme tamamen IMDb kimligi uzerinden yapilir; baslik benzerligi kullanilmaz.
 */
function getStreams(id, mediaType, season, episode) {
  if (mediaType !== 'tv' && mediaType !== 'movie' && mediaType !== 'anime') return Promise.resolve([]);

  var rid = Math.floor(Math.random() * 900000 + 100000);
  var logPrefix = '[PowerSinema][rid:' + rid + ']';
  console.log(logPrefix + ' getStreams start { id: ' + id + ', tur: ' + mediaType + ', S: ' + season + ', E: ' + episode + ' }');

  return toImdbId(id, mediaType).then(function (imdbId) {
    return loadList().then(function (map) {
      var entry = map[imdbId] || null;
      if (entry) {
        console.log(logPrefix + ' liste eslesmesi bulundu: ' + imdbId + ' (' + (entry.title || 'isimsiz') + ')');
      } else {
        console.log(logPrefix + ' listede ' + imdbId + ' yok; dogrudan Vixolity manifest denenecek');
      }

      // Aday manifest adresleri (sinirli ve deterministik; karisikligi onler).
      var candidates = [];
      function addCandidate(u) {
        if (!u) return;
        u = normalizeManifestUrl(u);
        for (var i = 0; i < candidates.length; i++) {
          if (candidates[i] === u) return;
        }
        candidates.push(u);
      }

      if (mediaType === 'movie' || ((mediaType === 'anime') && !season)) {
        if (entry && entry.url) addCandidate(entry.url);
        addCandidate(MANIFEST_HOST + '/vs/' + imdbId);
      } else {
        // Dizi/anime bolumu: Vixolity bolum duzeni /vs/<imdb>/s<sezon>/e<bolum>
        var s = toInt(season) || 1;
        var e = toInt(episode) || 1;
        addCandidate(MANIFEST_HOST + '/vs/' + imdbId + '/s' + s + '/e' + pad2(e));
        addCandidate(MANIFEST_HOST + '/vs/' + imdbId + '/s' + s + '/e' + e);
        addCandidate(MANIFEST_HOST + '/vs/' + imdbId);
      }

      // Adaylar sirayla denenir; ilk basarili manifest akisa cevrilir (deterministik sirada).
      var idx = 0;
      var lastError = 'Aday manifest yok';

      function tryNext() {
        if (idx >= candidates.length) {
          throw new Error(lastError);
        }
        var u = candidates[idx++];
        return resolveManifest(u).then(function (info) {
          if (info.pl) {
            console.log(logPrefix + ' manifest cozuldu: ' + u +
              (info.pl.isMaster ? ' (master, ' + info.pl.variants.length + ' kalite)' : ' (medya playlist)'));
            var title = (entry && entry.title) ? entry.title : imdbId;
            return [infoToStream(info, title)];
          }
          lastError = u + ' -> ' + info.error;
          console.log(logPrefix + ' manifest basarisiz: ' + lastError);
          return tryNext();
        });
      }
      return tryNext();
    });
  }).catch(function (err) {
    console.log(logPrefix + ' HATA: ' + (err && err.message ? err.message : err));
    return [];
  });
}

module.exports = { getStreams: getStreams };
