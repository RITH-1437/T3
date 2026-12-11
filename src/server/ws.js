import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf || ''), 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

class WSClient extends EventEmitter {
  constructor(socket, id) {
    super();
    this.socket = socket;
    this.id = id;
    this.closed = false;
    this.subscriptions = new Set(['*']);
    this._buffer = Buffer.alloc(0);
    this._fragments = [];
    this._fragOpcode = null;

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._cleanup());
    socket.on('error', () => this._cleanup());
    socket.on('end', () => this._cleanup());
  }

  send(obj) {
    if (this.closed || this.socket.destroyed || !this.socket.writable) return false;
    try {
      const data = typeof obj === 'string' ? obj : JSON.stringify(obj);
      this.socket.write(encodeFrame(0x1, Buffer.from(data, 'utf8')));
      return true;
    } catch {
      this._cleanup();
      return false;
    }
  }

  ping() {
    if (this.closed || this.socket.destroyed || !this.socket.writable) return;
    try { this.socket.write(encodeFrame(0x9, Buffer.alloc(0))); } catch {}
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    try {
      const reasonBuf = Buffer.from(reason, 'utf8');
      const payload = Buffer.alloc(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      this.socket.write(encodeFrame(0x8, payload));
      this.socket.end();
    } catch {}
    this.emit('close');
  }

  _cleanup() {
    if (this.closed) return;
    this.closed = true;
    try { this.socket.destroy(); } catch {}
    this.emit('close');
  }

  _onData(chunk) {
    this._buffer = Buffer.concat([this._buffer, chunk]);
    if (this._buffer.length > 4_000_000) {
      this.close(1009, 'Message too large');
      return;
    }
    while (this._buffer.length >= 2) {
      const b0 = this._buffer[0];
      const b1 = this._buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this._buffer.length < offset + 2) return;
        payloadLen = this._buffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (this._buffer.length < offset + 8) return;
        const bigLen = this._buffer.readBigUInt64BE(offset);
        if (bigLen > BigInt(4_000_000)) { this.close(1009, 'Frame too large'); return; }
        payloadLen = Number(bigLen);
        offset += 8;
      }

      const maskLen = masked ? 4 : 0;
      if (this._buffer.length < offset + maskLen + payloadLen) return;

      let maskKey = null;
      if (masked) {
        maskKey = this._buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      const payload = Buffer.from(this._buffer.subarray(offset, offset + payloadLen));
      this._buffer = this._buffer.subarray(offset + payloadLen);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
      }

      if (opcode === 0x8) { // close
        this.close(1000);
        return;
      }
      if (opcode === 0x9) { // ping -> pong
        try { this.socket.write(encodeFrame(0xA, payload)); } catch {}
        continue;
      }
      if (opcode === 0xA) { // pong
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          this._dispatchMessage(opcode, payload);
        } else {
          this._fragOpcode = opcode;
          this._fragments = [payload];
        }
      } else if (opcode === 0x0 && this._fragOpcode !== null) {
        this._fragments.push(payload);
        if (this._fragments.reduce((n, f) => n + f.length, 0) > 4_000_000) {
          this.close(1009, 'Message too large');
          return;
        }
        if (fin) {
          const full = Buffer.concat(this._fragments);
          const op = this._fragOpcode;
          this._fragments = [];
          this._fragOpcode = null;
          this._dispatchMessage(op, full);
        }
      }
    }
  }

  _dispatchMessage(opcode, payload) {
    if (opcode !== 0x1) return;
    const text = payload.toString('utf8');
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
    this.emit('message', parsed);
  }
}

export class NativeWebSocketServer extends EventEmitter {
  constructor(httpServer, { path = '/ws', heartbeatMs = 25000, verify = null } = {}) {
    super();
    this.path = path;
    this.verify = verify;
    this.clients = new Set();
    this._seq = 0;

    httpServer.on('upgrade', (req, socket) => {
      try {
        const url = new URL(req.url, 'http://localhost');
        if (url.pathname !== this.path) {
          socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        if (this.verify) {
          const verdict = this.verify(req);
          if (verdict && verdict.ok === false) {
            socket.write(`HTTP/1.1 ${verdict.status || 403} Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
            socket.destroy();
            return;
          }
        }
        const key = req.headers['sec-websocket-key'];
        if (!key) {
          socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
        const headers = [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${accept}`,
          '\r\n',
        ].join('\r\n');
        socket.write(headers);
        socket.setNoDelay(true);

        const client = new WSClient(socket, `ws_${++this._seq}`);
        this.clients.add(client);
        client.on('close', () => this.clients.delete(client));
        client.on('message', (msg) => this.emit('message', client, msg));
        this.emit('connection', client, req);
      } catch {
        try { socket.destroy(); } catch {}
      }
    });

    this._heartbeat = setInterval(() => {
      for (const client of this.clients) client.ping();
    }, heartbeatMs);
    this._heartbeat.unref?.();

    httpServer.on('close', () => this.close());
  }

  broadcast(event) {
    for (const client of this.clients) {
      client.send(event);
    }
  }

  close() {
    clearInterval(this._heartbeat);
    for (const client of [...this.clients]) client.close(1001, 'Server closing');
    this.clients.clear();
  }
}
