const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const SETS_DIR = path.join(__dirname, 'sets');
const EXTS = ['.mp3', '.wav', '.m4a', '.ogg', '.opus', '.aac', '.flac', '.webm'];

// Każdy podkatalog sets/<nazwa> to osobny zestaw: cues.json, meta.json i audio/ z dołączonymi nagraniami.
const sets = {};
for (const name of fs.readdirSync(SETS_DIR).sort()) {
  const dir = path.join(SETS_DIR, name);
  if (!fs.existsSync(path.join(dir, 'cues.json'))) continue;
  const meta = fs.existsSync(path.join(dir, 'meta.json')) ? require(path.join(dir, 'meta.json')) : {};
  const cues = require(path.join(dir, 'cues.json'));
  sets[name] = { name, label: meta.label || name, title: meta.title || name, cues, ids: new Set(cues.map(c => c.id)),
    builtin: path.join(dir, 'audio'), uploads: path.join(DATA_DIR, name), tts: meta.tts || null };
  fs.mkdirSync(sets[name].uploads, { recursive: true });
}

const app = express();
const pad = id => String(id).padStart(2, '0');
function findIn(dir, id) {
  for (const e of EXTS) {
    const p = path.join(dir, pad(id) + e);
    if (fs.existsSync(p)) return p;
  }
  return null;
}
// Nagranie wgrane z panelu ma pierwszeństwo przed dołączonym do apki.
const findFile = (s, id) => findIn(s.uploads, id) || findIn(s.builtin, id);
function removeFile(s, id) { let p; while ((p = findIn(s.uploads, id))) fs.unlinkSync(p); }

app.param('set', (req, res, next, name) => {
  if (!Object.prototype.hasOwnProperty.call(sets, name)) return res.status(404).json({ error: 'Nie ma takiego zestawu' });
  req.set_ = sets[name]; next();
});

app.get('/api/sets', (req, res) => res.json(Object.values(sets).map(s => ({ name: s.name, label: s.label, title: s.title, count: s.cues.length, tts: !!s.tts }))));

// Generowanie nagrań z tekstów komend (tylko zestawy z "tts" w meta.json). Klucz: zmienna ELEVENLABS_API_KEY.
// Zapisujemy skrót tekstu każdego nagrania, żeby po zmianie tekstu stare nagranie uznać za nieaktualne.
const textHash = t => crypto.createHash('sha1').update(t).digest('hex').slice(0, 16);
const hashFile = s => path.join(s.uploads, 'texts.json');
const readHashes = s => { try { return JSON.parse(fs.readFileSync(hashFile(s), 'utf8')); } catch (e) { return {}; } };
const writeHash = (s, id, h) => { const all = readHashes(s); all[id] = h; fs.writeFileSync(hashFile(s), JSON.stringify(all)); };
const isCurrent = (s, c, hashes) => !!findFile(s, c.id) && hashes[c.id] === textHash(c.text);

// sets/<nazwa>/import.json: gotowe nagrania z ElevenLabs pod bezpośrednimi linkami. Serwer pobiera je sam,
// bez klucza API, o ile tekst komendy się nie zmienił (zgadza się skrót).
const readImport = s => { try { return JSON.parse(fs.readFileSync(path.join(SETS_DIR, s.name, 'import.json'), 'utf8')); } catch (e) { return {}; } };
async function fetchAudio(urls) {
  for (const u of urls.filter(Boolean)) {
    try { const r = await fetch(u); if (r.ok) { const b = Buffer.from(await r.arrayBuffer()); if (b.length > 1000) return b; } } catch (e) {}
  }
  return null;
}
async function importOne(s, c, imp) {
  const e = imp[c.id];
  if (!e || e.hash !== textHash(c.text)) return false;
  const buf = await fetchAudio([e.url, e.alt]);
  if (!buf) return false;
  removeFile(s, c.id);
  fs.writeFileSync(path.join(s.uploads, pad(c.id) + '.mp3'), buf);
  writeHash(s, c.id, e.hash);
  return true;
}
async function importAll(s) {
  const imp = readImport(s); if (!Object.keys(imp).length) return;
  const hashes = readHashes(s); let ok = 0;
  for (const c of s.cues) if (!isCurrent(s, c, hashes) && await importOne(s, c, imp)) ok++;
  console.log(`Import ${s.name}: pobrano ${ok} nagrań`);
}

app.get('/api/:set/tts', (req, res) => {
  const s = req.set_;
  if (!s.tts) return res.status(400).json({ error: 'Ten zestaw nie ma generowania nagrań' });
  const hashes = readHashes(s);
  const imp = readImport(s);
  res.json({ keySet: !!process.env.ELEVENLABS_API_KEY || Object.keys(imp).length > 0, todo: s.cues.filter(c => !isCurrent(s, c, hashes)).map(c => c.id) });
});

app.post('/api/:set/generate/:id', async (req, res) => {
  const s = req.set_, id = Number(req.params.id), c = s.cues.find(x => x.id === id);
  if (!s.tts) return res.status(400).json({ error: 'Ten zestaw nie ma generowania nagrań' });
  if (!c) return res.status(404).json({ error: 'Nie ma takiej komendy' });
  if (await importOne(s, c, readImport(s))) return res.json({ ok: true, id, imported: true });
  const key = process.env.ELEVENLABS_API_KEY;
  if (!key) return res.status(500).json({ error: 'Brak zmiennej ELEVENLABS_API_KEY w ustawieniach Railway' });
  try {
    const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${s.tts.voice_id}?output_format=mp3_44100_128`, {
      method: 'POST',
      headers: { 'xi-api-key': key, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
      body: JSON.stringify({ text: c.text, model_id: s.tts.model_id || 'eleven_multilingual_v2',
        voice_settings: { stability: 0.5, similarity_boost: 0.8, style: 0.3, use_speaker_boost: true } }),
    });
    if (!r.ok) return res.status(502).json({ error: `ElevenLabs ${r.status}: ${(await r.text()).slice(0, 200)}` });
    const buf = Buffer.from(await r.arrayBuffer());
    removeFile(s, id);
    fs.writeFileSync(path.join(s.uploads, pad(id) + '.mp3'), buf);
    writeHash(s, id, textHash(c.text));
    res.json({ ok: true, id });
  } catch (e) { res.status(502).json({ error: String(e.message || e) }); }
});

app.get('/api/:set/cues', (req, res) => {
  const s = req.set_;
  res.json(s.cues.map(c => {
    const f = findFile(s, c.id);
    return { ...c, hasAudio: !!f, v: f ? Math.round(fs.statSync(f).mtimeMs) : 0 };
  }));
});

app.get('/audio/:set/:id', (req, res) => {
  const f = findFile(req.set_, Number(req.params.id));
  if (!f) return res.status(404).end();
  res.set('Cache-Control', 'no-cache').sendFile(f);
});

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024, files: 40 } });
// Jeden plik z ?id=N trafia do tej komendy; bez id numer bierzemy z początku nazwy pliku (np. 07_film.mp3).
app.post('/api/:set/upload', upload.array('files'), (req, res) => {
  const s = req.set_;
  const forced = req.query.id ? Number(req.query.id) : null;
  const saved = [], skipped = [];
  for (const f of req.files || []) {
    const name = Buffer.from(f.originalname, 'latin1').toString('utf8');
    const ext = path.extname(name).toLowerCase();
    const m = name.match(/^\D*(\d{1,2})/);
    const id = forced || (m ? Number(m[1]) : null);
    if (!EXTS.includes(ext)) { skipped.push(`${name} (format ${ext || '?'} nieobsługiwany)`); continue; }
    if (!s.ids.has(id)) { skipped.push(`${name} (brak numeru 1–${s.cues.length} na początku nazwy)`); continue; }
    removeFile(s, id);
    fs.writeFileSync(path.join(s.uploads, pad(id) + ext), f.buffer);
    if (s.tts) writeHash(s, id, textHash(s.cues.find(c => c.id === id).text));
    saved.push(id);
  }
  res.json({ saved, skipped });
});

app.delete('/api/:set/audio/:id', (req, res) => { removeFile(req.set_, Number(req.params.id)); res.json({ ok: true }); });

app.use(express.static(path.join(__dirname, 'public')));
app.listen(PORT, () => {
  console.log(`Panel działa na porcie ${PORT}, zestawy: ${Object.keys(sets).join(', ')}`);
  for (const s of Object.values(sets)) importAll(s).catch(e => console.log('Import', s.name, e.message));
});
