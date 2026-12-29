import { createServer } from "node:net";

/** Loopback-only SMTP capture. No credentials or message contents are logged. */
export async function createSmtpFixture(options = {}) {
  const messages = [];
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.setEncoding("utf8");
    let buffer = "";
    let data = false;
    let lines = [];
    let from = "";
    let to = [];
    if (options.hang === true || options.hang === "greeting") return;
    socket.write("220 localhost fixture\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data) {
          if (line !== ".") { lines.push(line.startsWith("..") ? line.slice(1) : line); continue; }
          data = false;
          const raw = `${lines.join("\r\n")}\r\n`;
          let text = raw.slice(raw.indexOf("\r\n\r\n") + 4);
          if (/Content-Transfer-Encoding: quoted-printable/i.test(raw)) {
            text = Buffer.from(text.replace(/=\r\n/g, "").replace(/=([0-9A-F]{2})/gi,
              (_, hex) => String.fromCharCode(Number.parseInt(hex, 16))), "latin1").toString("utf8");
          } else if (/Content-Transfer-Encoding: base64/i.test(raw)) text = Buffer.from(text, "base64").toString("utf8");
          const message = { from, to: [...to], raw, text };
          options.onData?.(message);
          if (options.hang === "data") continue;
          if (options.reject === "data") { socket.write("550 message rejected\r\n"); continue; }
          messages.push(message);
          socket.write("250 message accepted\r\n");
          continue;
        }
        const command = line.split(" ", 1)[0].toUpperCase();
        if (command === "EHLO" || command === "HELO") socket.write("250 localhost\r\n");
        else if (command === "MAIL") { from = line.slice(5); to = []; socket.write("250 sender accepted\r\n"); }
        else if (command === "RCPT") {
          if (options.reject === true || options.reject === "recipient") socket.write("550 recipient rejected\r\n");
          else { to.push(line.slice(5)); socket.write("250 recipient accepted\r\n"); }
        } else if (command === "DATA") { data = true; lines = []; socket.write("354 send message\r\n"); }
        else if (command === "QUIT") socket.end("221 bye\r\n");
        else if (command === "RSET" || command === "NOOP") socket.write("250 ok\r\n");
        else socket.write("502 unsupported command\r\n");
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    host: "127.0.0.1", port: server.address().port, messages,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}
