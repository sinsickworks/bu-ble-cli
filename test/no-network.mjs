// Preloaded with --import to prove a command stays offline: any attempt to
// resolve a name, connect, listen or fetch fails loudly.
import dgram from 'node:dgram';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import tls from 'node:tls';

const blocked = (what) => () => {
    process.stderr.write(`NETWORK-BLOCKED: ${what}\n`);
    throw new Error(`network blocked: ${what}`);
};

net.Socket.prototype.connect = blocked('socket connect');
net.Server.prototype.listen = blocked('server listen');
net.connect = blocked('net.connect');
net.createConnection = blocked('net.createConnection');
tls.connect = blocked('tls.connect');
http.request = blocked('http.request');
http.get = blocked('http.get');
https.request = blocked('https.request');
https.get = blocked('https.get');
dns.lookup = blocked('dns.lookup');
dns.resolve = blocked('dns.resolve');
dns.promises.lookup = blocked('dns.promises.lookup');
dgram.createSocket = blocked('dgram.createSocket');
globalThis.fetch = blocked('fetch');
globalThis.WebSocket = blocked('WebSocket');
syncBuiltinESMExports();
