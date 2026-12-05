// Loads a settings file into process.env. Forgiving on purpose: handles Notepad's BOM,
// UTF-16 files, quotes, spaces around =, and a file accidentally saved as settings.env.txt.
import { existsSync, readFileSync } from 'node:fs';

export function parseSettings(buf) {
  let text;
  if (buf[0] === 0xff && buf[1] === 0xfe) text = buf.subarray(2).toString('utf16le');
  else if (buf[0] === 0xfe && buf[1] === 0xff) text = Buffer.from(buf.subarray(2)).swap16().toString('utf16le');
  else text = buf.toString('utf8');
  text = text.replace(/^﻿/, '');
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i < 1) continue;
    const key = line.slice(0, i).trim().replace(/^﻿/, '');
    let val = line.slice(i + 1).trim();
    if (val.length >= 2 && ((val[0] === '"' && val.at(-1) === '"') || (val[0] === "'" && val.at(-1) === "'"))) val = val.slice(1, -1);
    out[key] = val;
  }
  return out;
}

export function loadSettings(file) {
  const candidates = [file, `${file}.txt`];
  const found = candidates.find((f) => existsSync(f));
  if (!found) { console.error(`Settings file not found: ${file}`); return; }
  const vals = parseSettings(readFileSync(found));
  for (const [k, v] of Object.entries(vals)) if (v && !process.env[k]) process.env[k] = v;
  console.log(`Settings loaded from ${found} (${Object.keys(vals).filter((k) => vals[k]).length} values)`);
}
