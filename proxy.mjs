import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import zlib from "node:zlib";

// ---------- config (env overrides) ----------
const target = process.env.PROXY_TARGET || "http://10.10.10.10:11435";
const TARGET = new URL(target.includes("://") ? target : `http://${target}`);
const PORT = Number(process.env.PROXY_PORT || 8099);
const HOST = process.env.PROXY_HOST || undefined; // undefined = all interfaces
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error(`Invalid PROXY_PORT: ${process.env.PROXY_PORT}`);
  process.exit(1);
}
const BRIEF = !!process.env.PROXY_BRIEF;
const RAW = !!process.env.PROXY_RAW;
const LIVE = !!process.env.PROXY_LIVE; // print thinking/answer tokens as they arrive
const MAX = Number(process.env.PROXY_MAX ?? (BRIEF ? 300 : Infinity));

if (TARGET.protocol !== "http:") {
  console.error("Only http:// targets are supported by this proxy.");
  process.exit(1);
}

// ---------- session log (always on) ----------
// One file per proxy run, everything in the order it happened.
const LOG_DIR = process.env.PROXY_LOG_DIR ?? "proxy-logs";
fs.mkdirSync(LOG_DIR, { recursive: true });
const LOG_FILE = path.join(
  LOG_DIR,
  `session-${new Date().toISOString().replace(/[:.]/g, "-")}.log`,
);
const logOut = fs.createWriteStream(LOG_FILE, { flags: "a" });
logOut.on("error", (e) => console.error(`log write failed: ${e.message}`));

let lastSource = "";
// A new header is written only when the request or event type changes.
function record(id, kind, data = "") {
  const source = `#${id} ${kind}`;
  if (source !== lastSource)
    logOut.write(`\n===== ${new Date().toISOString()} ${source} =====\n`);
  lastSource = source;
  logOut.write(data);
}

// Collect network chunks into whole lines, so that concurrent requests
// never cut into the middle of each other's lines.
function lineRecorder(id, kind) {
  let pending = [];
  const flush = () => {
    if (pending.length) record(id, kind, Buffer.concat(pending));
    pending = [];
  };
  return {
    write(c) {
      const cut = c.lastIndexOf(10) + 1;
      if (!cut) return void pending.push(c);
      pending.push(c.subarray(0, cut));
      flush();
      if (cut < c.length) pending.push(c.subarray(cut));
    },
    flush,
  };
}

const headerText = (headers) =>
  maskHeaders(headers)
    .map(([k, v]) => `${k}: ${v}\n`)
    .join("");

// ---------- tiny ANSI helpers ----------
const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (s) =>
  useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s);
const bold = paint("1");
const dim = paint("2");
const red = paint("31");
const green = paint("32");
const yellow = paint("33");
const magenta = paint("35");
const cyan = paint("36");
const roleColor = {
  system: magenta,
  user: cyan,
  assistant: green,
  tool: yellow,
};

// ---------- formatting helpers ----------
const ms = (n) => (n < 1000 ? `${n} ms` : `${(n / 1000).toFixed(1)} s`);
const clock = () => new Date().toTimeString().slice(0, 8);
const indent = (text, pad) =>
  text
    .split("\n")
    .map((l) => pad + l)
    .join("\n");
const shorten = (s, max = MAX) =>
  s.length <= max ? s : s.slice(0, max) + dim(` … (+${s.length - max} chars)`);

// Hide huge base64 blobs (images etc.) so the console stays readable
const stripBase64 = (s) =>
  s.replace(/[A-Za-z0-9+/=]{200,}/g, (m) => `<base64 ${m.length} chars>`);

const asText = (content) =>
  content == null
    ? ""
    : stripBase64(
        typeof content === "string" ? content : JSON.stringify(content),
      );

// Reasoning field differs per server:
//   Ollama /v1 -> reasoning, vLLM/DeepSeek -> reasoning_content, Ollama native -> thinking
const reasoningOf = (o) =>
  o?.reasoning_content ?? o?.reasoning ?? o?.thinking ?? "";

const argsText = (a) =>
  a == null ? "" : typeof a === "string" ? a : JSON.stringify(a);

const omit = (obj, key) =>
  Object.fromEntries(Object.entries(obj).filter(([k]) => k !== key));

const maskHeaders = (headers) =>
  Object.entries(headers).map(([k, v]) => {
    const value = Array.isArray(v) ? v.join(", ") : String(v);
    return [
      k,
      /^(authorization|x-api-key|api-key)$/i.test(k)
        ? value.slice(0, 12) + "…(masked)"
        : value,
    ];
  });

function printHeaders(label, headers) {
  if (BRIEF) return;
  console.log(`  ${bold(label)}`);
  for (const [k, v] of maskHeaders(headers))
    console.log(`    ${dim(k + ":")} ${v}`);
}

const nsToMs = (ns) => (ns == null ? "?" : ms(Math.round(ns / 1e6)));

// Ollama native final chunk / JSON response timing stats (nanoseconds)
function timingLine(j) {
  if (j?.total_duration == null) return null;
  return dim(
    `timing: total ${nsToMs(j.total_duration)} · load ${nsToMs(j.load_duration)} · prompt eval ${nsToMs(j.prompt_eval_duration)} · eval ${nsToMs(j.eval_duration)}`,
  );
}

// ---------- request printing ----------
function printRequest(id, req, raw) {
  console.log(
    `\n${bold(cyan(`▶ #${id}`))} ${bold(`${req.method} ${req.url}`)}  ${dim(`${clock()} · ${raw.length} bytes`)}`,
  );

  printHeaders("request headers", req.headers);
  if (RAW)
    console.log(
      `  ${bold("raw body")}\n${indent(stripBase64(raw.toString("utf8")), "    ")}`,
    );

  let json;
  try {
    json = JSON.parse(raw.toString("utf8"));
  } catch {
    console.log(indent(shorten(stripBase64(raw.toString("utf8"))), "  "));
    return;
  }

  const { messages, tools, ...rest } = json;
  const meta = Object.entries(rest)
    .filter(([, v]) => typeof v !== "object" || v === null)
    .map(([k, v]) => `${dim(k + "=")}${v}`)
    .join("  ");
  if (meta) console.log(`  ${meta}`);

  // every nested field (chat_template_kwargs, system blocks, input, ...)
  for (const [k, v] of Object.entries(rest)) {
    if (typeof v === "object" && v !== null)
      console.log(
        `  ${dim(k + "=")}${shorten(stripBase64(JSON.stringify(v)))}`,
      );
  }

  // Ollama /api/generate style prompt
  if (typeof json.prompt === "string") {
    console.log(`  ${bold("prompt")} ${dim(`${json.prompt.length} chars`)}`);
    console.log(indent(shorten(json.prompt), "      "));
  }
  if (typeof json.system === "string") {
    console.log(`  ${bold(magenta("system"))}`);
    console.log(indent(shorten(json.system), "      "));
  }

  if (Array.isArray(messages)) {
    console.log(`  ${bold("messages")} ${dim(`(${messages.length})`)}`);
    messages.forEach((m, i) => {
      const text = asText(m.content);
      const colorRole = roleColor[m.role] ?? ((s) => s);
      const extra = m.tool_call_id
        ? ` ${dim(`tool_call_id=${m.tool_call_id}`)}`
        : "";
      const imgs = Array.isArray(m.images)
        ? ` ${dim(`${m.images.length} image(s)`)}`
        : "";
      console.log(
        `    ${dim(`[${i}]`)} ${bold(colorRole(String(m.role).padEnd(9)))} ${dim(`${text.length} chars`)}${extra}${imgs}`,
      );
      const th = reasoningOf(m);
      if (th)
        console.log(
          dim(indent("thinking: " + shorten(asText(th)), "        ")),
        );
      if (text) console.log(indent(shorten(text), "        "));
      for (const tc of m.tool_calls ?? []) {
        console.log(
          `        ${yellow("→ tool_call")} ${tc.function?.name}(${argsText(tc.function?.arguments)})${tc.id ? " " + dim(tc.id) : ""}`,
        );
      }
    });
  }

  if (Array.isArray(tools) && tools.length) {
    console.log(`  ${bold("tools")} ${dim(`(${tools.length})`)}`);
    for (const t of tools) {
      const f = t.function ?? {};
      const schemaSize = JSON.stringify(f.parameters ?? {}).length;
      console.log(
        `    ${yellow(f.name)} ${dim(`desc ${(f.description ?? "").length} chars, schema ${schemaSize} chars`)}`,
      );
      if (!BRIEF) {
        if (f.description)
          console.log(
            `      ${dim("description:")}\n${indent(f.description, "        ")}`,
          );
        console.log(
          `      ${dim("parameters:")}\n${indent(JSON.stringify(f.parameters ?? {}, null, 2), "        ")}`,
        );
      }
    }
  }
}

// ---------- response handling ----------
function newStreamState(t0) {
  return {
    t0,
    buf: "",
    keepalives: 0,
    chunks: 0,
    firstTokenAt: null,
    firstThinkAt: null,
    text: "",
    thinking: "",
    toolCalls: {},
    usage: null,
    timing: null,
    finish: null,
    lastTick: 0,
    ticking: false,
    liveKind: null,
  };
}

function tick(id, st) {
  if (LIVE || !process.stdout.isTTY) return;
  st.lastTick = Date.now();
  st.ticking = true;
  process.stdout.write(
    `\r\x1b[2K  ${dim(`#${id} streaming… [${st.chunks} chunks · ${st.keepalives} heartbeats · think ${st.thinking.length} · text ${st.text.length} · ${ms(Date.now() - st.t0)}]`)}`,
  );
}

function endTick(st) {
  if (st.ticking && process.stdout.isTTY) {
    process.stdout.write("\r\x1b[2K");
    st.ticking = false;
  }
}

// Print tokens as they arrive (PROXY_LIVE=1)
function live(st, kind, text) {
  if (!LIVE) return;
  endTick(st);
  if (st.liveKind !== kind) {
    process.stdout.write(
      `\n  ${kind === "think" ? dim("thinking ▸") : green("assistant ▸")} `,
    );
    st.liveKind = kind;
  }
  process.stdout.write(kind === "think" ? dim(text) : text);
}

// Map Anthropic (/v1/messages) and Responses API (/v1/responses) events
// onto the OpenAI chat shape, so one code path handles all of them.
function adapt(j) {
  if (typeof j.type !== "string") return j;
  const as = (delta, more) => ({ choices: [{ delta, ...more }] });
  const call = (index, fn) => ({ tool_calls: [{ index, function: fn }] });
  const d = j.delta;
  switch (j.type) {
    case "content_block_start":
      return j.content_block?.type === "tool_use"
        ? as(call(j.index, { name: j.content_block.name }))
        : j;
    case "content_block_delta":
      if (d?.partial_json != null)
        return as(call(j.index, { arguments: d.partial_json }));
      return as({ content: d?.text, reasoning_content: d?.thinking });
    case "message_delta":
      return {
        ...as({}, { finish_reason: d?.stop_reason }),
        usage: j.usage && { completion_tokens: j.usage.output_tokens },
      };
    case "response.output_item.added":
      return j.item?.type === "function_call"
        ? as(call(j.output_index, { name: j.item.name }))
        : j;
    case "response.function_call_arguments.delta":
      return as(call(j.output_index, { arguments: d }));
    case "response.output_text.delta":
      return as({ content: d });
    case "response.reasoning_text.delta":
    case "response.reasoning_summary_text.delta":
      return as({ reasoning_content: d });
    case "response.completed":
      return {
        ...as({}, { finish_reason: "completed" }),
        usage: j.response?.usage && {
          prompt_tokens: j.response.usage.input_tokens,
          completion_tokens: j.response.usage.output_tokens,
        },
      };
    default:
      return j;
  }
}

// Handles OpenAI SSE ("data: {...}") AND Ollama native NDJSON ("{...}")
function handleStreamLine(id, st, line) {
  if (line.startsWith(":")) {
    st.keepalives++;
    tick(id, st);
    return;
  }
  let payload;
  if (line.startsWith("data:")) payload = line.slice(5).trim();
  else if (line.startsWith("{")) payload = line;
  else return;
  if (payload === "[DONE]") return;

  let j;
  try {
    j = JSON.parse(payload);
  } catch {
    return;
  }
  if (j.error) {
    endTick(st);
    console.log(`  ${red("✖ server error:")} ${JSON.stringify(j.error)}`);
    return;
  }
  st.chunks++;
  tick(id, st);
  j = adapt(j);

  // normalize: OpenAI chat, Ollama /api/chat, Ollama /api/generate
  const choice = j.choices?.[0];
  const delta = choice?.delta ?? j.message ?? {};
  const content = delta.content ?? j.response ?? "";
  const thinking = reasoningOf(delta) || (j.thinking ?? "");

  const finish =
    choice?.finish_reason ?? (j.done ? (j.done_reason ?? "done") : null);
  if (finish) st.finish = finish;

  if (j.usage)
    st.usage = {
      prompt: j.usage.prompt_tokens,
      completion: j.usage.completion_tokens,
    };
  if (j.done && j.eval_count != null)
    st.usage = { prompt: j.prompt_eval_count, completion: j.eval_count };
  if (j.done && j.total_duration != null) st.timing = timingLine(j);
  if (j.timings) st.timing = dim(`timings: ${JSON.stringify(j.timings)}`); // llama.cpp

  if (thinking) {
    if (st.firstThinkAt === null) st.firstThinkAt = Date.now() - st.t0;
    st.thinking += thinking;
    live(st, "think", thinking);
  }
  if (content) {
    if (st.firstTokenAt === null) st.firstTokenAt = Date.now() - st.t0;
    st.text += content;
    live(st, "text", content);
  }

  (delta.tool_calls ?? []).forEach((tc, i) => {
    // OpenAI streams by index; Ollama native sends whole calls without index
    const key = tc.index ?? `n${st.chunks}-${i}`;
    const slot = (st.toolCalls[key] ??= { name: "", args: "" });
    if (tc.function?.name) slot.name += tc.function.name;
    const a = tc.function?.arguments;
    if (a != null) slot.args += argsText(a);
  });
}

function printStreamSummary(id, status, st, total) {
  endTick(st);
  if (LIVE) process.stdout.write("\n");
  console.log(
    `\r\x1b[2K${bold(green(`◀ #${id}`))} ${bold(status)} stream done in ${bold(ms(total))} ` +
      dim(
        `· first think ${st.firstThinkAt === null ? "-" : ms(st.firstThinkAt)} · first token ${st.firstTokenAt === null ? "never" : ms(st.firstTokenAt)} · ${st.keepalives} keepalives · ${st.chunks} chunks · finish=${st.finish ?? "?"}`,
      ),
  );
  if (!LIVE) {
    if (st.thinking)
      console.log(
        `  ${dim(`thinking (${st.thinking.length} chars)`)}\n${dim(indent(shorten(st.thinking), "      "))}`,
      );
    if (st.text)
      console.log(
        `  ${green("assistant")}\n${indent(shorten(st.text), "      ")}`,
      );
  }
  for (const t of Object.values(st.toolCalls))
    console.log(
      "  " + yellow("→ tool_call") + " " + t.name + "(" + t.args + ")",
    );
  if (st.usage)
    console.log(
      `  ${dim(`tokens: prompt ${st.usage.prompt ?? "?"} · completion ${st.usage.completion ?? "?"}`)}`,
    );
  if (st.timing) console.log(`  ${st.timing}`);
  if (!st.text && !st.thinking && !Object.keys(st.toolCalls).length)
    console.log(`  ${dim("(no content)")}`);
}

function printJsonResponse(id, status, bodyBuf, total) {
  const color = status >= 400 ? red : green;
  console.log(
    `${bold(color(`◀ #${id}`))} ${bold(status)} in ${bold(ms(total))} ${dim(`· ${bodyBuf.length} bytes`)}`,
  );
  let j;
  try {
    j = JSON.parse(bodyBuf.toString("utf8"));
  } catch {
    console.log(indent(shorten(bodyBuf.toString("utf8")), "  "));
    return;
  }
  if (j.error) {
    console.log(`  ${red("✖ error:")} ${JSON.stringify(j.error)}`);
    return;
  }

  // OpenAI chat | Ollama /api/chat | Ollama /api/generate
  const msg =
    j.choices?.[0]?.message ??
    j.message ??
    (j.response != null
      ? { content: j.response, thinking: j.thinking }
      : undefined);

  if (!msg) console.log(indent(shorten(JSON.stringify(j, null, 2)), "  "));

  if (!BRIEF) {
    const extra = [
      j.id && `id=${j.id}`,
      j.model && `model=${j.model}`,
      (j.choices?.[0]?.finish_reason ?? j.done_reason) &&
        `finish=${j.choices?.[0]?.finish_reason ?? j.done_reason}`,
    ]
      .filter(Boolean)
      .join("  ");
    if (extra) console.log(`  ${dim(extra)}`);
  }

  const think = reasoningOf(msg);
  if (think)
    console.log(
      `  ${dim(`thinking (${think.length} chars)`)}\n${dim(indent(shorten(think), "      "))}`,
    );
  if (msg?.content)
    console.log(
      `  ${green("assistant")}\n${indent(shorten(msg.content), "      ")}`,
    );
  for (const tc of msg?.tool_calls ?? []) {
    console.log(
      `  ${yellow("→ tool_call")} ${tc.function?.name}(${argsText(tc.function?.arguments)})`,
    );
  }
  if (j.usage) {
    console.log(
      `  ${dim(`tokens: prompt ${j.usage.prompt_tokens} · completion ${j.usage.completion_tokens} · total ${j.usage.total_tokens}`)}`,
    );
  }
  if (j.eval_count != null)
    console.log(
      `  ${dim(`tokens: prompt ${j.prompt_eval_count} · completion ${j.eval_count}`)}`,
    );
  if (j.timings)
    console.log(`  ${dim(`timings: ${JSON.stringify(j.timings)}`)}`);
  const t = timingLine(j);
  if (t) console.log(`  ${t}`);
}

// ---------- HTTP reader for the COPY of the traffic ----------
// It only observes. Forwarding never waits for it or depends on it.
function httpReader({ head, body, end }) {
  let buf = Buffer.alloc(0);
  let state = "head"; // head | length | size | chunk | crlf | trailer | close | raw
  let left = 0;

  const line = () => {
    const i = buf.indexOf("\r\n");
    if (i < 0) return null;
    const l = buf.subarray(0, i).toString("latin1");
    buf = buf.subarray(i + 2);
    return l;
  };
  const done = () => {
    state = "head";
    end();
  };

  return (data) => {
    buf = Buffer.concat([buf, data]);
    while (buf.length) {
      if (state === "head") {
        const i = buf.indexOf("\r\n\r\n");
        if (i < 0) return;
        const text = buf.subarray(0, i).toString("latin1");
        buf = buf.subarray(i + 4);
        const [start, ...lines] = text.split("\r\n");
        const pairs = lines.map((l) => {
          const c = l.indexOf(":");
          return [l.slice(0, c), l.slice(c + 1).trim()];
        });
        const headers = Object.fromEntries(
          pairs.map(([k, v]) => [k.toLowerCase(), v]),
        );
        // framing: none | chunked | length | close | raw (upgraded connection)
        const framing = head(start, pairs, headers);
        if (framing === "interim") continue;
        if (framing === "none") done();
        else if (framing === "chunked") state = "size";
        else if (framing === "length") {
          left = Number(headers["content-length"]);
          if (left) state = "length";
          else done();
        } else state = framing;
      } else if (state === "length" || state === "chunk") {
        const part = buf.subarray(0, left);
        buf = buf.subarray(part.length);
        left -= part.length;
        body(part);
        if (!left) {
          if (state === "length") done();
          else state = "crlf";
        }
      } else if (state === "close" || state === "raw") {
        body(buf);
        buf = Buffer.alloc(0);
      } else {
        const l = line();
        if (l === null) return;
        if (state === "size") {
          left = parseInt(l, 16);
          state = left ? "chunk" : "trailer";
        } else if (state === "crlf") state = "size";
        else if (l === "") done();
        else body(Buffer.from(`[trailer] ${l}\n`));
      }
    }
  };
}

const framingOf = (h, otherwise) =>
  /chunked/i.test(h["transfer-encoding"] ?? "")
    ? "chunked"
    : h["content-length"] !== undefined
      ? "length"
      : otherwise;

const headText = (start, pairs) =>
  `${start}\n${maskHeaders(Object.fromEntries(pairs))
    .map(([k, v]) => `${k}: ${v}\n`)
    .join("")}`;

// for the log only; the bytes on the wire stay compressed
function decode(buf, encoding) {
  const fn = {
    gzip: zlib.gunzipSync,
    deflate: zlib.inflateSync,
    br: zlib.brotliDecompressSync,
  }[encoding];
  try {
    return fn ? fn(buf) : buf;
  } catch {
    return buf;
  }
}

// ---------- observer: one per TCP connection ----------
let counter = 0;

function observe() {
  const waiting = []; // requests that have no complete response yet
  let req; // request being read
  let res; // response being read

  const readRequest = httpReader({
    head(start, pairs, headers) {
      const [method, url] = start.split(" ");
      req = { id: ++counter, t0: Date.now(), method, url, headers, chunks: [] };
      waiting.push(req);
      record(req.id, "REQUEST headers", headText(start, pairs));
      return framingOf(headers, "none");
    },
    body(c) {
      req.chunks.push(c);
    },
    end() {
      const raw = decode(
        Buffer.concat(req.chunks),
        req.headers["content-encoding"],
      );
      req.sent = true;
      record(req.id, "REQUEST body", raw);
      printRequest(req.id, req, raw);
    },
  });

  function emit(c) {
    res.log.write(c);
    if (!res.isStream) return void res.chunks.push(c);
    res.st.buf += res.utf8.write(c);
    const lines = res.st.buf.split("\n");
    res.st.buf = lines.pop() ?? "";
    for (const l of lines) handleStreamLine(res.id, res.st, l.trim());
  }

  function finish(incomplete) {
    const total = Date.now() - res.t0;
    if (res.encoding) {
      const whole = decode(Buffer.concat(res.packed), res.encoding);
      res.encoding = null;
      emit(whole);
    }
    res.log.flush();
    const status = incomplete ? `${res.status} INCOMPLETE` : res.status;
    if (res.isStream) {
      if (res.st.buf.trim())
        handleStreamLine(res.id, res.st, res.st.buf.trim());
      printStreamSummary(res.id, status, res.st, total);
    } else
      printJsonResponse(res.id, res.status, Buffer.concat(res.chunks), total);
    if (!incomplete) record(res.id, "END", `complete after ${ms(total)}\n`);
    res = null;
  }

  const readResponse = httpReader({
    head(start, pairs, headers) {
      const status = Number(start.split(" ")[1]);
      const r = waiting[0];
      const id = r?.id ?? "?";
      record(id, "RESPONSE headers", headText(start, pairs));
      if (status < 200 && status !== 101) return "interim";
      const encoding = headers["content-encoding"];
      res = {
        id,
        t0: r?.t0 ?? Date.now(),
        status,
        encoding: /^(gzip|deflate|br)$/.test(encoding ?? "") ? encoding : null,
        packed: [],
        chunks: [],
        isStream:
          status === 101 ||
          /event-stream|ndjson/.test(headers["content-type"] ?? ""),
        st: newStreamState(r?.t0 ?? Date.now()),
        utf8: new StringDecoder("utf8"),
        log: lineRecorder(id, "RESPONSE body"),
      };
      printHeaders(`#${id} response headers (${status})`, headers);
      if (status === 101) return "raw";
      if (r?.method === "HEAD" || status === 204 || status === 304)
        return "none";
      const framing = framingOf(headers, "close");
      res.closeDelimited = framing === "close";
      return framing;
    },
    body(c) {
      if (res.encoding) res.packed.push(c);
      else emit(c);
    },
    end() {
      finish(false);
      waiting.shift();
    },
  });

  // connection is gone: keep whatever had arrived
  function closed(reason) {
    const r = waiting[0];
    if (!r) return;
    if (!r.sent)
      record(r.id, "REQUEST body (partial)", Buffer.concat(r.chunks));
    // a response without a length ends normally when the server closes
    const normal = reason === "server closed" && res?.closeDelimited;
    if (res) finish(!normal);
    if (!normal) {
      record(r.id, "CONNECTION CLOSED early", `${reason}\n`);
      console.log(red(`✖ #${r.id} ${reason} before the response finished`));
    }
    waiting.length = 0;
  }

  return { readRequest, readResponse, closed };
}

// ---------- the proxy: raw TCP, byte for byte ----------
net
  .createServer({ allowHalfOpen: true }, (client) => {
    const server = net.connect({
      host: TARGET.hostname.replace(/^\[|\]$/g, ""), // IPv6 brackets
      port: Number(TARGET.port || 80),
      allowHalfOpen: true,
    });
    const tap = observe();
    let over = false;

    // a bug in logging must never break the connection
    const safely = (fn, arg) => {
      try {
        fn(arg);
      } catch (e) {
        console.error(red(`logging error (traffic unaffected): ${e.message}`));
      }
    };
    const stop = (reason) => {
      if (over) return;
      over = true;
      safely(tap.closed, reason);
    };

    client.on("data", (c) => over || safely(tap.readRequest, c));
    server.on("data", (c) => over || safely(tap.readResponse, c));
    client.pipe(server); // pipe() also passes on a normal end of stream
    server.pipe(client);

    client.on("end", () => stop("client closed"));
    server.on("end", () => stop("server closed"));
    // an abrupt break on one side is passed to the other side as a reset
    client.on("error", (e) => {
      stop(`client error: ${e.message}`);
      server.resetAndDestroy();
    });
    server.on("error", (e) => {
      stop(`server error: ${e.message}`);
      client.resetAndDestroy();
    });
  })
  .listen(PORT, HOST, () => {
    console.log(
      `${bold("proxy")} ${HOST ?? ""}:${PORT} ${dim("→")} ${TARGET.origin}`,
    );
    console.log(dim(`session log: ${path.resolve(LOG_FILE)}`));
  });
