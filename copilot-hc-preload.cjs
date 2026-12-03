'use strict';

// Preloaded into Copilot CLI via `node --require` by copilot-hc.js.
// Rewrites ANSI SGR / OSC color sequences and answers terminal theme queries
// in-process on stdout/stderr, eliminating the extra node-pty ConPTY hop.

const fs = require('node:fs');
const { StringDecoder } = require('node:string_decoder');
const {
  createRewriteState,
  rewrite,
  rewriteOsc,
} = require('./copilot-hc.js');

const MAX_SEQ_LEN = 40;
const OSC11_QUERY_RE = /\x1b\]11;\?(?:\x07|\x1b\\)/g;
const OSC10_QUERY_RE = /\x1b\]10;\?(?:\x07|\x1b\\)/g;

function createStreamFilter({ onQueryReply } = {}) {
  let tail = '';
  const rewriteState = createRewriteState();

  function processChunk(input) {
    if (!input) return '';
    let combined = tail + input;
    tail = '';

    if (combined.includes('\x1b[?996n')) {
      if (onQueryReply) onQueryReply('\x1b[?997;1n');
      combined = combined.replace(/\x1b\[\?996n/g, '');
    }
    if (OSC11_QUERY_RE.test(combined)) {
      OSC11_QUERY_RE.lastIndex = 0;
      if (onQueryReply) onQueryReply('\x1b]11;rgb:0000/0000/0000\x1b\\');
      combined = combined.replace(OSC11_QUERY_RE, '');
    }
    if (OSC10_QUERY_RE.test(combined)) {
      OSC10_QUERY_RE.lastIndex = 0;
      if (onQueryReply) onQueryReply('\x1b]10;rgb:ffff/ffff/ffff\x1b\\');
      combined = combined.replace(OSC10_QUERY_RE, '');
    }

    if (!combined) return '';

    const lastEsc = combined.lastIndexOf('\x1b');
    let toProcess = combined;
    let newTail = '';
    if (lastEsc !== -1 && combined.length - lastEsc < MAX_SEQ_LEN) {
      const trailing = combined.slice(lastEsc);
      const isCompleteSgr = trailing.startsWith('\x1b[') && trailing.includes('m');
      const isCompleteOsc = trailing.startsWith('\x1b]') && (trailing.includes('\x07') || trailing.includes('\x1b\\'));
      if (!isCompleteSgr && !isCompleteOsc) {
        toProcess = combined.slice(0, lastEsc);
        newTail = trailing;
      }
    }
    tail = newTail;
    if (!toProcess) return '';
    return rewriteOsc(rewrite(toProcess, rewriteState));
  }

  function flushTail() {
    if (!tail) return '';
    const out = rewriteOsc(rewrite(tail, rewriteState));
    tail = '';
    return out;
  }

  return { processChunk, flushTail };
}

function wrapWriteStream(stream, filter) {
  const origWrite = stream.write.bind(stream);
  const utf8Decoder = new StringDecoder('utf8');
  stream.write = function wrappedWrite(chunk, encoding, callback) {
    let enc = encoding;
    let cb = callback;
    if (typeof enc === 'function') {
      cb = enc;
      enc = undefined;
    }
    let str;
    if (Buffer.isBuffer(chunk) || ArrayBuffer.isView(chunk)) {
      const buf = Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      const normEnc = typeof enc === 'string' && enc !== 'buffer' ? enc.toLowerCase() : 'utf8';
      str = normEnc === 'utf8' || normEnc === 'utf-8'
        ? utf8Decoder.write(buf)
        : buf.toString(normEnc);
    } else {
      const pending = utf8Decoder.end();
      str = pending ? pending + String(chunk) : String(chunk);
    }
    const transformed = filter.processChunk(str);
    if (!transformed) {
      if (typeof cb === 'function') process.nextTick(cb);
      return !stream.writableNeedDrain;
    }
    return origWrite(transformed, 'utf8', cb);
  };
  return {
    origWrite,
    flushDecoder() {
      const rest = utf8Decoder.end();
      return rest ? filter.processChunk(rest) : '';
    },
  };
}

function installPreload() {
  if (globalThis.__COPILOT_HC_PRELOAD_INSTALLED__) return;
  globalThis.__COPILOT_HC_PRELOAD_INSTALLED__ = true;

  const pushStdinReply = (reply) => {
    process.nextTick(() => {
      try {
        if (process.stdin && process.stdin.readable && !process.stdin.destroyed) {
          process.stdin.push(Buffer.from(reply, 'utf8'));
        }
      } catch (_) {}
    });
  };

  const stdoutFilter = createStreamFilter({ onQueryReply: pushStdinReply });
  const stderrFilter = createStreamFilter({ onQueryReply: pushStdinReply });

  const outWrap = wrapWriteStream(process.stdout, stdoutFilter);
  const errWrap = wrapWriteStream(process.stderr, stderrFilter);

  process.on('exit', () => {
    try {
      const outRest = outWrap.flushDecoder() + stdoutFilter.flushTail();
      if (outRest) fs.writeSync(1, outRest);
    } catch (_) {}
    try {
      const errRest = errWrap.flushDecoder() + stderrFilter.flushTail();
      if (errRest) fs.writeSync(2, errRest);
    } catch (_) {}
  });
}

if (process.env.COPILOT_HC_PRELOAD === '1') {
  installPreload();
}

module.exports = {
  createStreamFilter,
  wrapWriteStream,
  installPreload,
};
