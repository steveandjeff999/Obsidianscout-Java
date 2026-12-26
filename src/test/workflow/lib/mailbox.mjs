/** A mail server for the test: accepts everything on 127.0.0.1 and keeps it, so nothing is ever really sent. */
import net from 'node:net';

export class Mailbox {
  messages = [];

  async start() {
    this.server = net.createServer((socket) => {
      socket.on('error', () => {});
      let buffer = '';
      let reading = null;
      let to; // per connection: mails can arrive at the same time
      const reply = (line) => socket.write(`${line}\r\n`);
      reply('220 workflow.test ESMTP');
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        for (let end = buffer.indexOf('\r\n'); end >= 0; end = buffer.indexOf('\r\n')) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (reading) {
            if (line === '.') { this.messages.push(reading); reading = null; reply('250 OK'); } else reading.raw += `${line}\n`;
          } else if (/^(EHLO|HELO)/i.test(line)) reply('250 workflow.test');
          else if (/^RCPT TO:/i.test(line)) { to = line.match(/<(.*)>/)?.[1]; reply('250 OK'); }
          else if (/^DATA/i.test(line)) { reading = { to, raw: '' }; reply('354 Go ahead'); }
          else if (/^QUIT/i.test(line)) { reply('221 Bye'); socket.end(); }
          else reply('250 OK');
        }
      });
    });
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = this.server.address().port;
    return this;
  }

  /** The body of the newest message to [address], with its transfer encoding undone. */
  latest(address) {
    const message = this.messages.filter((item) => item.to === address).at(-1);
    if (!message) return null;
    const split = message.raw.indexOf('\n\n');
    const [head, body] = [message.raw.slice(0, split), message.raw.slice(split + 2)];
    if (/transfer-encoding:\s*base64/i.test(head)) return Buffer.from(body, 'base64').toString('utf8');
    if (/transfer-encoding:\s*quoted-printable/i.test(head)) {
      return body.replace(/=\n/g, '').replace(/=([0-9A-F]{2})/gi, (_all, hex) => String.fromCharCode(parseInt(hex, 16)));
    }
    return body;
  }

  stop() { return new Promise((resolve) => (this.server ? this.server.close(resolve) : resolve())); }
}
