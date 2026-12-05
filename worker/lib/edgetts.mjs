// Free neural text-to-speech through Microsoft Edge's "Read aloud" service
// (the same service the edge-tts project uses). Indonesian voices:
//   id-ID-ArdiNeural (male), id-ID-GadisNeural (female)
// Returns the MP3 audio plus the time of every spoken word (for subtitles).
// Uses a tiny built-in WebSocket client so it needs no npm packages.

import https from 'node:https';
import crypto from 'node:crypto';

const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const CHROMIUM_FULL = '143.0.3650.75';
const CHROMIUM_MAJOR = CHROMIUM_FULL.split('.')[0];
const HOST = process.env.EDGE_TTS_HOST || 'speech.platform.bing.com';
const PATH = '/consumer/speech/synthesize/readaloud/edge/v1';
const WIN_EPOCH = 11644473600;
let clockSkew = 0; // seconds, corrected from the server's Date header after a 403

export const VOICES = {
  ardi: 'id-ID-ArdiNeural',
  gadis: 'id-ID-GadisNeural',
};

function secMsGec() {
  let ticks = Date.now() / 1000 + clockSkew + WIN_EPOCH;
  ticks -= ticks % 300;
  ticks *= 1e7; // 100-nanosecond intervals
  return crypto.createHash('sha256').update(`${ticks.toFixed(0)}${TRUSTED_CLIENT_TOKEN}`, 'ascii').digest('hex').toUpperCase();
}
const uuid = () => crypto.randomUUID().replace(/-/g, '');
const dateStr = () => new Date().toUTCString().replace('GMT', 'GMT+0000 (Coordinated Universal Time)');
const escXml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

// ---------- minimal WebSocket client (RFC 6455) ----------
function wsConnect(host, path, headers) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const req = https.request({
      host,
      path,
      port: Number(process.env.EDGE_TTS_PORT) || 443,
      rejectUnauthorized: process.env.EDGE_TTS_INSECURE ? false : true,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
        ...headers,
      },
    });
    req.setTimeout(20000, () => req.destroy(new Error('koneksi TTS timeout')));
    req.on('response', (res) => {
      const err = new Error(`TTS ditolak server (HTTP ${res.statusCode})`);
      err.status = res.statusCode;
      err.date = res.headers.date;
      res.resume();
      reject(err);
    });
    req.on('error', reject);
    req.on('upgrade', (res, socket, head) => {
      let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
      const listeners = { message: () => {}, close: () => {} };
      let frag = null;
      let fragBinary = false;
      const sendFrame = (opcode, payload) => {
        const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
        const mask = crypto.randomBytes(4);
        let header;
        if (data.length < 126) {
          header = Buffer.from([0x80 | opcode, 0x80 | data.length]);
        } else if (data.length < 65536) {
          header = Buffer.alloc(4);
          header[0] = 0x80 | opcode;
          header[1] = 0x80 | 126;
          header.writeUInt16BE(data.length, 2);
        } else {
          header = Buffer.alloc(10);
          header[0] = 0x80 | opcode;
          header[1] = 0x80 | 127;
          header.writeBigUInt64BE(BigInt(data.length), 2);
        }
        const masked = Buffer.alloc(data.length);
        for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i & 3];
        socket.write(Buffer.concat([header, mask, masked]));
      };
      const parse = () => {
        for (;;) {
          if (buf.length < 2) return;
          const fin = (buf[0] & 0x80) !== 0;
          const opcode = buf[0] & 0x0f;
          const masked = (buf[1] & 0x80) !== 0;
          let len = buf[1] & 0x7f;
          let off = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2));
            off = 10;
          }
          const maskKey = masked ? buf.subarray(off, off + 4) : null;
          if (masked) off += 4;
          if (buf.length < off + len) return;
          let payload = Buffer.from(buf.subarray(off, off + len));
          buf = buf.subarray(off + len);
          if (maskKey) for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
          if (opcode === 0x8) {
            socket.end();
            return;
          }
          if (opcode === 0x9) {
            sendFrame(0xa, payload);
            continue;
          }
          if (opcode === 0xa) continue;
          if (opcode === 0x1 || opcode === 0x2) {
            if (fin) listeners.message(opcode === 0x2, payload);
            else {
              frag = [payload];
              fragBinary = opcode === 0x2;
            }
          } else if (opcode === 0x0 && frag) {
            frag.push(payload);
            if (fin) {
              listeners.message(fragBinary, Buffer.concat(frag));
              frag = null;
            }
          }
        }
      };
      socket.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        parse();
      });
      socket.on('close', () => listeners.close());
      socket.on('error', () => listeners.close());
      resolve({
        send: (text) => sendFrame(0x1, text),
        close: () => {
          try {
            sendFrame(0x8, Buffer.alloc(0));
          } catch {}
          socket.end();
        },
        on: (ev, fn) => (listeners[ev] = fn),
      });
      if (buf.length) parse();
    });
    req.end();
  });
}

function splitHeaders(text) {
  const i = text.indexOf('\r\n\r\n');
  const head = i >= 0 ? text.slice(0, i) : text;
  const out = {};
  for (const line of head.split('\r\n')) {
    const j = line.indexOf(':');
    if (j > 0) out[line.slice(0, j).trim().toLowerCase()] = line.slice(j + 1).trim();
  }
  return { headers: out, body: i >= 0 ? text.slice(i + 4) : '' };
}

// text -> { audio: Buffer (mp3 24 kHz mono), words: [{word, start, end}] (seconds) }
export async function synthesize(text, { voice = VOICES.ardi, rate = '+0%', pitch = '+0Hz', volume = '+0%' } = {}) {
  const voiceName = voice.includes('Microsoft') ? voice : `Microsoft Server Speech Text to Speech Voice (${voice.split('-').slice(0, 2).join('-')}, ${voice.split('-').slice(2).join('-')})`;
  const connect = () =>
    wsConnect(HOST, `${PATH}?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}&ConnectionId=${uuid()}&Sec-MS-GEC=${secMsGec()}&Sec-MS-GEC-Version=1-${CHROMIUM_FULL}`, {
      Pragma: 'no-cache',
      'Cache-Control': 'no-cache',
      Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
      'User-Agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROMIUM_MAJOR}.0.0.0 Safari/537.36 Edg/${CHROMIUM_MAJOR}.0.0.0`,
      'Accept-Encoding': 'gzip, deflate, br, zstd',
      'Accept-Language': 'en-US,en;q=0.9',
      Cookie: `muid=${crypto.randomBytes(16).toString('hex').toUpperCase()};`,
    });
  let ws;
  try {
    ws = await connect();
  } catch (e) {
    if (e.status !== 403 || !e.date) throw e;
    // the token depends on the clock: fix our clock from the server and try once more
    clockSkew = (new Date(e.date).getTime() - Date.now()) / 1000;
    ws = await connect();
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    const words = [];
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error('TTS timeout (tidak ada jawaban 60 detik)'));
    }, 60000);
    let done = false;
    ws.on('message', (binary, data) => {
      if (binary) {
        const hlen = data.readUInt16BE(0);
        const { headers } = splitHeaders(data.subarray(2, 2 + hlen).toString('utf8'));
        if (headers.path === 'audio' && data.length > 2 + hlen) chunks.push(data.subarray(2 + hlen));
        return;
      }
      const { headers, body } = splitHeaders(data.toString('utf8'));
      if (headers.path === 'audio.metadata') {
        try {
          for (const m of JSON.parse(body).Metadata || []) {
            if (m.Type !== 'WordBoundary') continue;
            const start = m.Data.Offset / 1e7;
            const w = String(m.Data.text?.Text ?? '').trim();
            if (w) words.push({ word: w, start, end: start + m.Data.Duration / 1e7 });
          }
        } catch {}
      } else if (headers.path === 'turn.end') {
        done = true;
        clearTimeout(timer);
        ws.close();
        if (!chunks.length) return reject(new Error('TTS tidak mengirim audio'));
        resolve({ audio: Buffer.concat(chunks), words });
      }
    });
    ws.on('close', () => {
      if (done) return;
      clearTimeout(timer);
      if (chunks.length) resolve({ audio: Buffer.concat(chunks), words });
      else reject(new Error('Koneksi TTS terputus'));
    });
    ws.send(
      `X-Timestamp:${dateStr()}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
        '{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"true"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}\r\n',
    );
    const ssml =
      `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>` +
      `<voice name='${voiceName}'><prosody pitch='${pitch}' rate='${rate}' volume='${volume}'>${escXml(text)}</prosody></voice></speak>`;
    ws.send(`X-RequestId:${uuid()}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${dateStr()}Z\r\nPath:ssml\r\n\r\n${ssml}`);
  });
}
