// Testes do Caddyfile com o Cloudflare na frente (DEPLOY.md, "Cloudflare").
// Sobe o Caddy de verdade (mesma versão do docker-compose.yml) com o
// Caddyfile do projeto, trocando só os endereços: domínio → http://*.test e
// web/api/hub → um servidor local que devolve os cabeçalhos que recebeu.
//
// O que precisa continuar valendo:
//   - O site, a API e o Hub recebem em X-Forwarded-For UM IP só: o do
//     visitante (a API e o site leem esse cabeçalho; ver
//     apps/api/src/common/client-ip.ts e apps/web/lib/visitante/ip.ts).
//   - Quem conecta direto no servidor não escolhe o próprio IP mandando
//     CF-Connecting-IP ou X-Forwarded-For forjado.
//   - Só as faixas oficiais do Cloudflare são "confiáveis".
//
// Precisa do binário do Caddy: CADDY_BIN=/caminho/caddy ou `caddy` no PATH.
// Sem ele, os testes que sobem o Caddy são pulados (a CI baixa o binário da
// imagem oficial antes; ver .github/workflows/e2e.yml).
// Rodar: node --test scripts/*.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const RAIZ = join(dirname(fileURLToPath(import.meta.url)), "..");
const CADDYFILE = readFileSync(join(RAIZ, "Caddyfile"), "utf8");
const COMPOSE = readFileSync(join(RAIZ, "docker-compose.yml"), "utf8");

// Faixas oficiais do Cloudflare (https://www.cloudflare.com/ips-v4 e
// /ips-v6), conferidas em 29/11/2026. Mudam raramente (a última mudança foi
// em 2021); quando mudarem, atualizar aqui E no Caddyfile.
const FAIXAS_CLOUDFLARE = [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22",
  "141.101.64.0/18", "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20",
  "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
  "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
  "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32",
  "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32",
];

function acharCaddy() {
  if (process.env.CADDY_BIN) return process.env.CADDY_BIN;
  const r = spawnSync("caddy", ["version"], { encoding: "utf8" });
  return r.status === 0 ? "caddy" : null;
}
const CADDY = acharCaddy();
const semCaddy = CADDY ? false : "sem binário do Caddy (defina CADDY_BIN)";

const portaLivre = () =>
  new Promise((ok) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
  });

// Caddyfile do projeto com endereços de teste. confiarLocal = finge que a
// conexão local (127.0.0.1) é um servidor do Cloudflare.
export function caddyfileDeTeste(texto, { porta, upstream, confiarLocal }) {
  const sites = [
    [/^\{\$DOMAIN\} \{/m, `http://site.test:${porta} {`],
    [/^www\.\{\$DOMAIN\} \{/m, `http://www.site.test:${porta} {`],
    [/^api\.\{\$DOMAIN\} \{/m, `http://api.site.test:${porta} {`],
    [/^hub\.\{\$DOMAIN\} \{/m, `http://hub.site.test:${porta} {`],
  ];
  let t = texto;
  for (const [de, para] of sites) {
    assert.match(t, de, `Caddyfile sem o bloco ${de}`);
    t = t.replace(de, para);
  }
  t = t.replace(/\b(web:3000|api:4000|hub:3100)\b/g, upstream);
  if (confiarLocal) {
    assert.match(t, /trusted_proxies static /, "Caddyfile sem trusted_proxies");
    t = t.replace(/trusted_proxies static /, "trusted_proxies static 127.0.0.1/32 ::1/128 ");
  }
  // Sem painel de administração (porta 2019) no teste.
  return /^\{\s*$/m.test(t.split("\n").find((l) => l.trim() && !l.trim().startsWith("#")) ?? "")
    ? t.replace(/^\{\s*$/m, "{\n\tadmin off")
    : `{\n\tadmin off\n}\n${t}`;
}

function adaptar(texto) {
  const dir = mkdtempSync(join(tmpdir(), "caddy-adapt-"));
  const arq = join(dir, "Caddyfile");
  writeFileSync(arq, texto);
  const r = spawnSync(CADDY, ["adapt", "--config", arq, "--adapter", "caddyfile"], {
    encoding: "utf8",
    env: { ...process.env, DOMAIN: "novoseminovo.com.br" },
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test("docker-compose usa a versão do Caddy testada (sintaxe de trusted_proxies/client_ip_headers)", () => {
  assert.match(COMPOSE, /image: caddy:2\.11\.9\b/);
});

test("Caddyfile válido para o Caddy (caddy validate)", { skip: semCaddy }, () => {
  const dir = mkdtempSync(join(tmpdir(), "caddy-validate-"));
  writeFileSync(join(dir, "Caddyfile"), CADDYFILE);
  const r = spawnSync(CADDY, ["validate", "--config", join(dir, "Caddyfile"), "--adapter", "caddyfile"], {
    encoding: "utf8",
    env: { ...process.env, DOMAIN: "novoseminovo.com.br", XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir },
  });
  assert.equal(r.status, 0, r.stderr);
});

test("confia SÓ nas faixas oficiais do Cloudflare e lê só o CF-Connecting-IP", { skip: semCaddy }, () => {
  const json = adaptar(CADDYFILE);
  const servidores = Object.values(json.apps.http.servers);
  assert.ok(servidores.length > 0);
  for (const s of servidores) {
    assert.deepEqual(s.trusted_proxies, { source: "static", ranges: FAIXAS_CLOUDFLARE });
    // X-Forwarded-For do Cloudflare carrega o que o visitante mandou na frente
    // (dá para forjar); CF-Connecting-IP o Cloudflare sempre sobrescreve.
    assert.deepEqual(s.client_ip_headers, ["CF-Connecting-IP"]);
  }
});

test("os quatro endereços continuam com o certificado automático (Let's Encrypt)", { skip: semCaddy }, () => {
  const json = adaptar(CADDYFILE);
  const hosts = Object.values(json.apps.http.servers)
    .flatMap((s) => s.routes ?? [])
    .flatMap((r) => r.match ?? [])
    .flatMap((m) => m.host ?? []);
  for (const h of ["novoseminovo.com.br", "www.novoseminovo.com.br", "api.novoseminovo.com.br", "hub.novoseminovo.com.br"]) {
    assert.ok(hosts.includes(h), h);
  }
  // Nenhum certificado fixo (Origin Certificate) nem emissor trocado.
  assert.equal(json.apps.tls, undefined);
});

// ---------- Caddy de verdade com um servidor de eco atrás ----------

let eco;
let portaEco;
const caddys = [];

async function subirCaddy(confiarLocal) {
  const porta = await portaLivre();
  const dir = mkdtempSync(join(tmpdir(), "caddy-run-"));
  const arq = join(dir, "Caddyfile");
  writeFileSync(arq, caddyfileDeTeste(CADDYFILE, { porta, upstream: `127.0.0.1:${portaEco}`, confiarLocal }));
  const proc = spawn(CADDY, ["run", "--config", arq, "--adapter", "caddyfile"], {
    env: { ...process.env, DOMAIN: "site.test", XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let log = "";
  proc.stderr.on("data", (d) => (log += d));
  caddys.push(proc);
  for (let i = 0; i < 100; i++) {
    const pronto = await new Promise((ok) => {
      const s = net.connect(porta, "127.0.0.1", () => (s.end(), ok(true))).on("error", () => ok(false));
    });
    if (pronto) return porta;
    if (proc.exitCode !== null) break;
    await new Promise((ok) => setTimeout(ok, 100));
  }
  throw new Error(`Caddy não subiu:\n${log}`);
}

function pedir(porta, host, { headers = {}, method = "GET", body } = {}) {
  return new Promise((ok, falha) => {
    const req = http.request({ host: "127.0.0.1", port: porta, method, path: "/x?y=1", headers: { host, ...headers } }, (res) => {
      let dados = "";
      res.on("data", (d) => (dados += d));
      res.on("end", () => ok({ status: res.statusCode, headers: res.headers, json: dados.startsWith("{") ? JSON.parse(dados) : null }));
    });
    req.on("error", falha);
    req.end(body);
  });
}

before(async () => {
  if (!CADDY) return;
  eco = http.createServer((req, res) => {
    let tamanho = 0;
    req.on("data", (d) => (tamanho += d.length));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ headers: req.headers, tamanho }));
    });
  });
  // WebSocket do chat: responde 101 e devolve o IP que chegou.
  eco.on("upgrade", (req, socket) => {
    socket.end(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Eco-Xff: ${req.headers["x-forwarded-for"]}\r\n\r\n`);
  });
  await new Promise((ok) => eco.listen(0, "127.0.0.1", ok));
  portaEco = eco.address().port;
});

after(() => {
  for (const p of caddys) p.kill("SIGKILL");
  eco?.close();
});

const HOSTS = ["site.test", "api.site.test", "hub.site.test"];

test("SEM Cloudflare (conexão direta): CF-Connecting-IP e X-Forwarded-For forjados não mudam o IP", { skip: semCaddy }, async () => {
  const porta = await subirCaddy(false);
  for (const host of HOSTS) {
    const r = await pedir(porta, host, { headers: { "cf-connecting-ip": "203.0.113.66", "x-forwarded-for": "198.51.100.66" } });
    assert.equal(r.status, 200, host);
    assert.equal(r.json.headers["x-forwarded-for"], "127.0.0.1", host);
    assert.equal(r.json.headers["cf-connecting-ip"], undefined, host);
  }
});

test("COM Cloudflare: repassa o CF-Connecting-IP como único X-Forwarded-For", { skip: semCaddy }, async () => {
  const porta = await subirCaddy(true);
  for (const host of HOSTS) {
    // O Cloudflare acrescenta o visitante ao X-Forwarded-For que o próprio
    // visitante mandou ("forjado, visitante"); só o CF-Connecting-IP vale.
    const r = await pedir(porta, host, { headers: { "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "6.6.6.6, 203.0.113.9" } });
    assert.equal(r.status, 200, host);
    assert.equal(r.json.headers["x-forwarded-for"], "203.0.113.9", host);
    const v6 = await pedir(porta, host, { headers: { "cf-connecting-ip": "2001:db8::7" } });
    assert.equal(v6.json.headers["x-forwarded-for"], "2001:db8::7", host);
  }
  // Pedido de servidor confiável sem CF-Connecting-IP: fica o IP da conexão.
  const sem = await pedir(porta, "site.test", { headers: { "x-forwarded-for": "6.6.6.6" } });
  assert.equal(sem.json.headers["x-forwarded-for"], "127.0.0.1");
  // Lixo no CF-Connecting-IP não vira IP (fica o da conexão).
  const lixo = await pedir(porta, "site.test", { headers: { "cf-connecting-ip": "<script>" } });
  assert.equal(lixo.json.headers["x-forwarded-for"], "127.0.0.1");
});

test("cabeçalhos de segurança, redirecionamento do www, envio de 12 MB e WebSocket continuam", { skip: semCaddy }, async () => {
  const porta = await subirCaddy(true);
  for (const host of HOSTS) {
    const r = await pedir(porta, host);
    assert.equal(r.headers["strict-transport-security"], "max-age=31536000; includeSubDomains", host);
    assert.equal(r.headers["x-content-type-options"], "nosniff", host);
    assert.equal(r.headers["x-frame-options"], "DENY", host);
  }
  assert.equal((await pedir(porta, "hub.site.test")).headers["x-robots-tag"], "noindex, nofollow");
  assert.equal((await pedir(porta, "hub.site.test")).headers["referrer-policy"], "same-origin");
  assert.equal((await pedir(porta, "site.test")).headers["referrer-policy"], "strict-origin-when-cross-origin");

  const www = await pedir(porta, "www.site.test");
  assert.equal(www.status, 308);
  assert.equal(www.headers.location, "https://site.test/x?y=1");

  const grande = Buffer.alloc(12 * 1024 * 1024, 1);
  const up = await pedir(porta, "api.site.test", { method: "POST", body: grande, headers: { "content-type": "application/octet-stream" } });
  assert.equal(up.status, 200);
  assert.equal(up.json.tamanho, grande.length);

  const ws = await new Promise((ok, falha) => {
    const req = http.request({
      host: "127.0.0.1", port: porta, path: "/socket.io/?EIO=4&transport=websocket",
      headers: { host: "api.site.test", connection: "Upgrade", upgrade: "websocket", "cf-connecting-ip": "203.0.113.5", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" },
    });
    req.on("upgrade", (res, socket) => (socket.destroy(), ok(res)));
    req.on("response", (res) => falha(new Error(`sem upgrade: ${res.statusCode}`)));
    req.on("error", falha);
    req.end();
  });
  assert.equal(ws.statusCode, 101);
  assert.equal(ws.headers["x-eco-xff"], "203.0.113.5");
});
