// Contract tests for the indexing-parity probe. Pure Node (node:test), no network: the
// fixture is a RECORDING of Base Sepolia — every log the agent and escrow emitted over
// blocks 48212900-48216700 (two prompts, their answers and their payments) and exactly what
// Studio had indexed for that window. Failure cases are mutations of that recording.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, it } = require('node:test');

const { keccak_256 } = require('@noble/hashes/sha3.js');

const probe = require('./parity-probe');

const FIXTURE = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, 'fixtures', 'parity-base-sepolia-48212900-48216700.json'),
    'utf8',
  ),
);
const ADDRESSES = { agent: FIXTURE.agent, escrow: FIXTURE.escrow };

const clone = (x) => JSON.parse(JSON.stringify(x));
const decoded = () => probe.decodeLogs(FIXTURE.logs, ADDRESSES);

/** keccak256 of an event's canonical signature, from the committed Hardhat artifact. */
function topicFromAbi(artifactFile, eventName) {
  const { abi } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'abis', artifactFile), 'utf8'));
  const ev = abi.find((e) => e.type === 'event' && e.name === eventName);
  const sig = `${eventName}(${ev.inputs.map((i) => i.type).join(',')})`;
  return `0x${Buffer.from(keccak_256(new TextEncoder().encode(sig))).toString('hex')}`;
}

describe('EVENTS', () => {
  it('topic hashes are the keccak of the committed ABI signatures', () => {
    assert.equal(probe.EVENTS.PromptSubmitted.topic, topicFromAbi('EVMAIAgent.json', 'PromptSubmitted'));
    assert.equal(probe.EVENTS.AnswerMessageAdded.topic, topicFromAbi('EVMAIAgent.json', 'AnswerMessageAdded'));
    assert.equal(probe.EVENTS.PaymentEscrowed.topic, topicFromAbi('EVMAIAgentEscrow.json', 'PaymentEscrowed'));
    assert.equal(probe.EVENTS.PaymentFinalized.topic, topicFromAbi('EVMAIAgentEscrow.json', 'PaymentFinalized'));
  });
});

describe('decodeLogs', () => {
  it('extracts the four event families from a real recording and ignores the rest', () => {
    const d = decoded();
    assert.deepEqual(d.promptSubmitted.map((e) => e.answerMessageId), ['95', '97']);
    assert.deepEqual(d.promptSubmitted.map((e) => e.promptMessageId), ['94', '96']);
    assert.deepEqual(d.answerAdded.map((e) => e.messageId), ['95', '97']);
    assert.deepEqual(d.paymentEscrowed.map((e) => e.escrowId), ['95', '97']);
    assert.deepEqual(d.paymentFinalized.map((e) => e.escrowId), ['95', '97']);
    assert.equal(d.ignored, FIXTURE.logs.length - 8);
  });

  it('decodes addresses lower-cased and amounts as decimal strings, matching the indexed entities', () => {
    const d = decoded();
    const pay95 = FIXTURE.entities.payments.find((p) => p.id === '95');
    const esc95 = d.paymentEscrowed.find((e) => e.escrowId === '95');
    assert.equal(esc95.amount, pay95.amount);
    assert.equal(esc95.user, pay95.user.toLowerCase());
    const ps95 = d.promptSubmitted.find((e) => e.answerMessageId === '95');
    assert.equal(ps95.user, FIXTURE.entities.promptRequests.find((p) => p.id === '95').user.toLowerCase());
    assert.equal(typeof ps95.blockNumber, 'number');
  });

  it('ignores a log from an unexpected address even when its topic matches', () => {
    const stray = clone(FIXTURE.logs.find((l) => l.topics[0] === probe.EVENTS.PromptSubmitted.topic));
    stray.address = '0x000000000000000000000000000000000000dEaD';
    const d = probe.decodeLogs([...FIXTURE.logs, stray], ADDRESSES);
    assert.equal(d.promptSubmitted.length, 2);
    assert.equal(d.ignored, FIXTURE.logs.length - 8 + 1);
  });
});

describe('compare', () => {
  const entities = () => clone(FIXTURE.entities);

  it('reports no gaps when the index matches the chain', () => {
    const r = probe.compare(decoded(), entities());
    assert.deepEqual(r.gaps, []);
    assert.deepEqual(r.counts, {
      promptSubmitted: 2, promptRequests: 2, answerAdded: 2, assistantMessages: 2,
      paymentEscrowed: 2, payments: 2, paymentFinalized: 2,
    });
  });

  it('names a PromptSubmitted whose PromptRequest was never indexed', () => {
    const e = entities();
    e.promptRequests = e.promptRequests.filter((p) => p.id !== '97');
    const { gaps } = probe.compare(decoded(), e);
    assert.deepEqual(gaps.map((g) => [g.kind, g.id]), [['prompt-request-missing', '97']]);
  });

  it('names a PromptRequest the chain never emitted (extra)', () => {
    const e = entities();
    e.promptRequests.push({ ...e.promptRequests[0], id: '99', promptMessageId: '98' });
    const { gaps } = probe.compare(decoded(), e);
    assert.deepEqual(gaps.map((g) => [g.kind, g.id]), [['prompt-request-extra', '99']]);
  });

  it('names a PromptRequest whose fields disagree with the event', () => {
    const e = entities();
    e.promptRequests.find((p) => p.id === '95').promptMessageId = '1';
    const { gaps } = probe.compare(decoded(), e);
    assert.equal(gaps.length, 1);
    assert.equal(gaps[0].kind, 'prompt-request-mismatch');
    assert.equal(gaps[0].id, '95');
    assert.match(gaps[0].detail, /promptMessageId/);
  });

  it('names an answered prompt the index still shows unanswered', () => {
    const e = entities();
    e.promptRequests.find((p) => p.id === '97').isAnswered = false;
    const { gaps } = probe.compare(decoded(), e);
    assert.deepEqual(gaps.map((g) => [g.kind, g.id]), [['prompt-request-not-answered', '97']]);
  });

  it('names an AnswerMessageAdded with no assistant Message, and does not count user messages', () => {
    const e = entities();
    e.messages = e.messages.filter((m) => m.id !== '95');
    const { gaps } = probe.compare(decoded(), e);
    assert.deepEqual(gaps.map((g) => [g.kind, g.id]), [['answer-message-missing', '95']]);
    const e2 = entities();
    e2.messages = e2.messages.filter((m) => m.role !== 'user');
    assert.deepEqual(probe.compare(decoded(), e2).gaps, []);
  });

  it('names an assistant Message the chain never emitted (extra)', () => {
    const e = entities();
    e.messages.push({ ...e.messages.find((m) => m.role === 'assistant'), id: '101', messageId: '101' });
    const { gaps } = probe.compare(decoded(), e);
    assert.deepEqual(gaps.map((g) => [g.kind, g.id]), [['answer-message-extra', '101']]);
  });

  it('names payments missing, extra, mismatched and not finalized', () => {
    const e = entities();
    e.payments = e.payments.filter((p) => p.id !== '95');
    assert.deepEqual(probe.compare(decoded(), e).gaps.map((g) => [g.kind, g.id]), [['payment-missing', '95']]);

    const e2 = entities();
    e2.payments.push({ ...e2.payments[0], id: '77' });
    assert.deepEqual(probe.compare(decoded(), e2).gaps.map((g) => [g.kind, g.id]), [['payment-extra', '77']]);

    const e3 = entities();
    e3.payments.find((p) => p.id === '97').amount = '1';
    const g3 = probe.compare(decoded(), e3).gaps;
    assert.deepEqual(g3.map((g) => [g.kind, g.id]), [['payment-mismatch', '97']]);
    assert.match(g3[0].detail, /amount/);

    const e4 = entities();
    e4.payments.find((p) => p.id === '97').status = 'PENDING';
    assert.deepEqual(probe.compare(decoded(), e4).gaps.map((g) => [g.kind, g.id]), [['payment-not-finalized', '97']]);
  });
});

describe('blockRanges', () => {
  it('splits an inclusive range into chunks no wider than the limit', () => {
    assert.deepEqual(probe.blockRanges(100, 1000, 200), [[100, 299], [300, 499], [500, 699], [700, 899], [900, 1000]]);
    assert.deepEqual(probe.blockRanges(5, 5, 200), [[5, 5]]);
  });
  it('rejects an inverted range', () => {
    assert.throws(() => probe.blockRanges(10, 9, 200), /FROM_BLOCK/);
  });
});

describe('resolveConfig', () => {
  const readConfig = (network) => {
    assert.equal(network, 'base-testnet');
    return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'base-testnet.json'), 'utf8'));
  };

  it('reads the probe variables and the network addresses', () => {
    const c = probe.resolveConfig(
      { RPC_URL: 'https://rpc.example/v2/key', GRAPH_URL: 'https://graph.example/q', FROM_BLOCK: '100', TO_BLOCK: '200', NETWORK: 'base-testnet' },
      { readConfig },
    );
    assert.equal(c.rpcUrl, 'https://rpc.example/v2/key');
    assert.equal(c.graphUrl, 'https://graph.example/q');
    assert.equal(c.fromBlock, 100);
    assert.equal(c.toBlock, 200);
    // The pair is whatever the network's config names: a new pair changes the file, not this test.
    const committed = readConfig('base-testnet');
    assert.equal(c.agent, committed.EVMAIAgent.address);
    assert.equal(c.escrow, committed.EVMAIAgentEscrow.address);
    // And the committed file names two different contract addresses, not a placeholder.
    const address = /^0x[0-9a-fA-F]{40}$/;
    assert.match(c.agent, address);
    assert.match(c.escrow, address);
    assert.notEqual(c.agent.toLowerCase(), c.escrow.toLowerCase());
    assert.equal(c.chunk, 200);
    assert.equal(c.toBlock, 200);
  });

  it("falls back to the run-day runner's TESTNET_* exports and leaves TO_BLOCK open", () => {
    const c = probe.resolveConfig(
      { TESTNET_RPC_URL: 'https://rpc.example', TESTNET_GRAPH_URL: 'https://graph.example', TESTNET_RUN_FROM_BLOCK: '4242', NETWORK: 'base-testnet', PARITY_LOG_CHUNK: '1000' },
      { readConfig },
    );
    assert.equal(c.rpcUrl, 'https://rpc.example');
    assert.equal(c.graphUrl, 'https://graph.example');
    assert.equal(c.fromBlock, 4242);
    assert.equal(c.toBlock, null);
    assert.equal(c.chunk, 1000);
  });

  it('fails once, naming every missing variable and never echoing a value', () => {
    assert.throws(
      () => probe.resolveConfig({ NETWORK: 'base-testnet', RPC_URL: 'https://rpc.example/v2/secretkey' }, { readConfig }),
      (err) => {
        assert.match(err.message, /GRAPH_URL/);
        assert.match(err.message, /FROM_BLOCK/);
        assert.doesNotMatch(err.message, /secretkey/);
        return true;
      },
    );
    assert.throws(() => probe.resolveConfig({ NETWORK: 'base-testnet', RPC_URL: 'x', GRAPH_URL: 'y', FROM_BLOCK: 'abc' }, { readConfig }), /FROM_BLOCK/);
  });

  it('names a config file whose contract addresses are missing, in the same throw as the env problems', () => {
    const flat = () => ({ EVMAIAgent: {} });
    assert.throws(
      () => probe.resolveConfig({ NETWORK: 'base-testnet', RPC_URL: 'x', GRAPH_URL: 'y', FROM_BLOCK: '1' }, { readConfig: flat }),
      /config\/base-testnet\.json is missing EVMAIAgent\.address[\s\S]*EVMAIAgentEscrow\.address/,
    );
  });

  it('validates the head-wait knobs: "0" means no wait, garbage fails by name, a zero poll is refused', () => {
    const base = { NETWORK: 'base-testnet', RPC_URL: 'x', GRAPH_URL: 'y', FROM_BLOCK: '1' };
    assert.equal(probe.resolveConfig({ ...base, PARITY_HEAD_WAIT_MS: '0' }, { readConfig }).headWaitMs, 0);
    assert.equal(probe.resolveConfig({ ...base }, { readConfig }).headWaitMs, 180_000);
    assert.throws(() => probe.resolveConfig({ ...base, PARITY_HEAD_WAIT_MS: 'abc' }, { readConfig }), /PARITY_HEAD_WAIT_MS/);
    assert.throws(() => probe.resolveConfig({ ...base, PARITY_HEAD_POLL_MS: '0' }, { readConfig }), /PARITY_HEAD_POLL_MS/);
    assert.equal(probe.resolveConfig({ ...base, PARITY_HEAD_POLL_MS: '250' }, { readConfig }).headPollMs, 250);
    assert.equal(probe.resolveConfig({ ...base }, { readConfig }).logPaceMs, 0);
    assert.equal(probe.resolveConfig({ ...base, PARITY_LOG_PACE_MS: '250' }, { readConfig }).logPaceMs, 250);
    assert.throws(() => probe.resolveConfig({ ...base, PARITY_LOG_PACE_MS: '-1' }, { readConfig }), /PARITY_LOG_PACE_MS/);
  });
});

describe('pageAll', () => {
  /** A fake Graph endpoint that honours first/skip over `rows`, in createdAt order. */
  const fakeGraph = (rows) => {
    const queries = [];
    const graph = async (q) => {
      queries.push(q);
      const first = Number(/first: (\d+)/.exec(q)[1]);
      const skip = Number(/skip: (\d+)/.exec(q)[1]);
      return { payments: rows.slice(skip, skip + first) };
    };
    return { graph, queries };
  };

  it('returns every entity across page boundaries, including ids that sort lexicographically before the cursor', async () => {
    // 2,500 decimal ids: "100" < "97" as strings, so an id_gt cursor of "97" would have skipped
    // every id of three or more digits. Offset paging must not care.
    const rows = Array.from({ length: 2500 }, (_, i) => ({ id: String(i + 1), createdAt: String(1_700_000_000 + i) }));
    const { graph, queries } = fakeGraph(rows);
    const all = await probe.pageAll(graph, { entity: 'payments', fields: 'id createdAt', where: 'createdAt_gte: 0' });
    assert.equal(all.length, 2500);
    assert.deepEqual(all.map((r) => r.id).slice(95, 101), ['96', '97', '98', '99', '100', '101']);
    assert.equal(queries.length, 3); // 1000 + 1000 + 500
    assert.ok(queries.every((q) => !q.includes('id_gt')), 'no lexicographic cursor');
    assert.ok(queries.every((q) => q.includes('orderBy: createdAt')), 'stable order across pages');
  });

  it('drops a duplicate that an unstable tie split across a page boundary would produce', async () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({ id: String(i + 1) }));
    const pages = [rows, [rows[999], { id: '1001' }]]; // the last row of page 1 comes back first on page 2
    const graph = async () => ({ payments: pages.shift() || [] });
    const all = await probe.pageAll(graph, { entity: 'payments', fields: 'id', where: 'createdAt_gte: 0' });
    assert.equal(all.length, 1001);
    assert.equal(new Set(all.map((r) => r.id)).size, 1001);
  });

  it('fails loudly instead of truncating when the window exceeds the graph-node skip cap', async () => {
    const rows = Array.from({ length: 7000 }, (_, i) => ({ id: String(i + 1) }));
    const { graph } = fakeGraph(rows);
    await assert.rejects(
      probe.pageAll(graph, { entity: 'payments', fields: 'id', where: 'createdAt_gte: 0' }),
      /more than 6000 payments.*narrow the block window/s,
    );
  });
});

describe('runProbe (against the recording served by a fake network)', () => {
  const config = () => ({
    rpcUrl: 'https://rpc.example/v2/secretkey', graphUrl: 'https://graph.example/q',
    fromBlock: FIXTURE.fromBlock, toBlock: FIXTURE.toBlock, agent: FIXTURE.agent, escrow: FIXTURE.escrow,
    chunk: 200, headWaitMs: 0, headPollMs: 0, logPaceMs: 0, reportFile: null,
  });

  /** Fake fetch: a JSON-RPC node serving the recording and a Graph endpoint serving `entities`. */
  function fakeNetwork({ entities = clone(FIXTURE.entities), head = FIXTURE.graph_meta.block.number, missingBlock, logLimit } = {}) {
    const calls = { rpc: [], graph: [] };
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      const json = (x) => ({ ok: true, status: 200, json: async () => x });
      if (new URL(url).host === 'rpc.example') {
        calls.rpc.push(body);
        const { method, params } = body;
        if (method === 'eth_blockNumber') return json({ jsonrpc: '2.0', id: body.id, result: `0x${(FIXTURE.toBlock + 10).toString(16)}` });
        if (method === 'eth_getBlockByNumber') {
          const n = parseInt(params[0], 16);
          if (n === missingBlock) return json({ jsonrpc: '2.0', id: body.id, result: null }); // reorged away
          const ts = n <= FIXTURE.fromBlock ? FIXTURE.fromTimestamp : FIXTURE.toTimestamp;
          return json({ jsonrpc: '2.0', id: body.id, result: { number: params[0], timestamp: `0x${ts.toString(16)}` } });
        }
        if (method === 'eth_getLogs') {
          const [{ fromBlock, toBlock }] = params;
          const a = parseInt(fromBlock, 16); const b = parseInt(toBlock, 16);
          // Alchemy's shape: HTTP 400 and a JSON-RPC error that states the plan's limit.
          if (logLimit && b - a + 1 > logLimit) {
            return { ok: false, status: 400, json: async () => ({ jsonrpc: '2.0', id: body.id, error: { code: -32600, message: `Under the Free tier plan, you can make eth_getLogs requests with up to a ${logLimit} block range. Based on your parameters, this block range should work: [${fromBlock}, 0x0]. Upgrade to PAYG for expanded limits.` } }) };
          }
          if (b - a + 1 > 200) return json({ jsonrpc: '2.0', id: body.id, error: { message: 'eth_getLogs is limited to a 200 range' } });
          const result = FIXTURE.logs.filter((l) => { const n = parseInt(l.blockNumber, 16); return n >= a && n <= b; });
          return json({ jsonrpc: '2.0', id: body.id, result });
        }
        throw new Error(`fake rpc: unexpected ${method}`);
      }
      calls.graph.push(body.query);
      return json({ data: { _meta: { block: { number: head } }, promptRequests: entities.promptRequests, messages: entities.messages, payments: entities.payments } });
    };
    return { fetchImpl, calls };
  }

  it('exits 0 and reports the counts when the index matches the chain', async () => {
    const net = fakeNetwork();
    const lines = [];
    const r = await probe.runProbe(config(), { fetchImpl: net.fetchImpl, log: (s) => lines.push(s), sleep: async () => {} });
    assert.equal(r.exitCode, 0);
    assert.deepEqual(r.report.gaps, []);
    assert.equal(r.report.counts.promptSubmitted, 2);
    assert.ok(lines.some((l) => /parity ok/i.test(l)), lines.join('\n'));
  });

  it('never asks the node for more than the chunk, so a 200-block public RPC limit holds', async () => {
    const net = fakeNetwork();
    await probe.runProbe(config(), { fetchImpl: net.fetchImpl, log: () => {}, sleep: async () => {} });
    const ranges = net.calls.rpc.filter((c) => c.method === 'eth_getLogs').map((c) => parseInt(c.params[0].toBlock, 16) - parseInt(c.params[0].fromBlock, 16) + 1);
    assert.ok(ranges.length >= 19, `expected ≥ 19 chunked requests, got ${ranges.length}`);
    assert.ok(ranges.every((w) => w <= 200));
  });

  it('adapts downward from a chunk above 200 when the public node answers HTTP 200 with its range error', async () => {
    const net = fakeNetwork();
    const lines = [];
    const r = await probe.runProbe({ ...config(), chunk: 1000 }, { fetchImpl: net.fetchImpl, log: (s) => lines.push(s), sleep: async () => {} });
    assert.equal(r.exitCode, 0, lines.join('\n'));
    const spans = net.calls.rpc.filter((c) => c.method === 'eth_getLogs').map((c) => parseInt(c.params[0].toBlock, 16) - parseInt(c.params[0].fromBlock, 16) + 1);
    assert.ok(spans[0] > 200, `first span should be the refused wide request, got ${spans[0]}`);
    assert.ok(spans.slice(1).every((n) => n <= 200), `spans after the refusal: ${spans.join(',')}`);
    assert.ok(lines.some((l) => /chunk 1000 → 200/.test(l)), lines.join('\n'));
  });

  it('adapts the chunk to the limit a provider states in its HTTP 400, then finishes (Alchemy free tier: 10)', async () => {
    // 2026-11-02 run day: 17 780-block window, Alchemy endpoint, default chunk 200 → every
    // eth_getLogs refused with HTTP 400 "up to a 10 block range", exit 2, nothing compared.
    const net = fakeNetwork({ logLimit: 10 });
    const lines = [];
    const r = await probe.runProbe(config(), { fetchImpl: net.fetchImpl, log: (s) => lines.push(s), sleep: async () => {} });
    assert.equal(r.exitCode, 0, lines.join('\n'));
    assert.equal(r.report.counts.promptSubmitted, 2);
    const spans = net.calls.rpc.filter((c) => c.method === 'eth_getLogs').map((c) => parseInt(c.params[0].toBlock, 16) - parseInt(c.params[0].fromBlock, 16) + 1);
    assert.ok(spans.length > 1, 'expected the window to be re-walked in smaller chunks');
    assert.ok(spans[0] > 10, `first span should be the refused wide request, got ${spans[0]}`);
    assert.ok(spans.slice(1).every((n) => n <= 10), `spans after the refusal: ${spans.join(',')}`);
    assert.ok(lines.some((l) => /chunk 200 → 10/.test(l)), lines.join('\n'));
  });

  it('retries an eth_getLogs span the provider throttles with HTTP 429, backing off, then finishes (Alchemy CU/s cap)', async () => {
    // 2026-11-10 run day: 33 471-block window at the stated 10-block cap → ~3 350 back-to-back
    // requests; Alchemy answered the first batch with HTTP 429 "exceeded its compute units per
    // second capacity" and the stage died in 10 s with an empty report.
    const net = fakeNetwork({ logLimit: 10 });
    let throttled = 0;
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === 'eth_getLogs' && throttled < 3) {
        throttled += 1;
        return { ok: false, status: 429, headers: { get: () => null }, json: async () => ({ jsonrpc: '2.0', id: body.id, error: { code: 429, message: 'Your app has exceeded its compute units per second capacity. If you have retries enabled, you can safely ignore this message.' } }) };
      }
      return net.fetchImpl(url, init);
    };
    const lines = [];
    const sleeps = [];
    const r = await probe.runProbe(config(), { fetchImpl, log: (s) => lines.push(s), sleep: async (ms) => { sleeps.push(ms); } });
    assert.equal(r.exitCode, 0, lines.join('\n'));
    assert.equal(r.report.counts.promptSubmitted, 2);
    assert.equal(throttled, 3, 'the fake should have throttled three attempts');
    const backoffs = sleeps.filter((ms) => ms >= 1000);
    assert.deepEqual(backoffs, [1000, 2000, 4000], `expected exponential backoff after each 429, got ${JSON.stringify(sleeps)}`);
    assert.ok(lines.some((l) => /HTTP 429/.test(l) && /retry/i.test(l)), lines.join('\n'));
  });

  it('honours retry-after on a 429 and paces the remaining requests once throttled', async () => {
    const net = fakeNetwork({ logLimit: 10 });
    let throttled = false;
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === 'eth_getLogs' && !throttled) {
        throttled = true;
        return { ok: false, status: 429, headers: { get: (h) => (h.toLowerCase() === 'retry-after' ? '3' : null) }, json: async () => ({ error: { code: 429, message: 'exceeded its compute units per second capacity' } }) };
      }
      return net.fetchImpl(url, init);
    };
    const sleeps = [];
    const r = await probe.runProbe(config(), { fetchImpl, log: () => {}, sleep: async (ms) => { sleeps.push(ms); } });
    assert.equal(r.exitCode, 0);
    assert.equal(sleeps[0], 3000, `first wait should follow retry-after, got ${JSON.stringify(sleeps)}`);
    const logRequests = sleeps.length - 1;
    assert.ok(logRequests > 5, 'expected paced requests after the throttle');
    assert.ok(sleeps.slice(1).every((ms) => ms === 250), `every request after a 429 should be paced by 250 ms, got ${JSON.stringify(sleeps.slice(1, 6))}`);
  });

  it('treats an HTTP 200 JSON-RPC error with code 429 as a throttle too', async () => {
    // Some providers answer a throttle in-band: HTTP 200 with { error: { code: 429 } }. postJson
    // returns that body, so rpc() must carry the JSON-RPC error on the thrown Error for isThrottle.
    const net = fakeNetwork({ logLimit: 10 });
    let throttled = 0;
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === 'eth_getLogs' && throttled < 2) {
        throttled += 1;
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ jsonrpc: '2.0', id: body.id, error: { code: 429, message: 'exceeded its compute units per second capacity' } }) };
      }
      return net.fetchImpl(url, init);
    };
    const sleeps = [];
    const r = await probe.runProbe(config(), { fetchImpl, log: () => {}, sleep: async (ms) => { sleeps.push(ms); } });
    assert.equal(r.exitCode, 0);
    assert.equal(throttled, 2);
    assert.deepEqual(sleeps.filter((ms) => ms >= 1000), [1000, 2000]);
  });

  it('waits at least one pace period on a retry-after of 0, so the throttled invariant holds', async () => {
    // Retry-After: 0 is legal; honouring it literally would fire the retry with no gap even though
    // pacing was just raised to 250 ms.
    const net = fakeNetwork({ logLimit: 10 });
    let throttled = false;
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === 'eth_getLogs' && !throttled) {
        throttled = true;
        return { ok: false, status: 429, headers: { get: (h) => (h.toLowerCase() === 'retry-after' ? '0' : null) }, json: async () => ({ error: { code: 429, message: 'exceeded its compute units per second capacity' } }) };
      }
      return net.fetchImpl(url, init);
    };
    const sleeps = [];
    const r = await probe.runProbe(config(), { fetchImpl, log: () => {}, sleep: async (ms) => { sleeps.push(ms); } });
    assert.equal(r.exitCode, 0);
    assert.equal(sleeps[0], 250, `the retry after a 0 s retry-after should still wait one pace period, got ${JSON.stringify(sleeps.slice(0, 3))}`);
    assert.ok(sleeps.every((ms) => ms >= 250), 'every gap after the throttle is at least the pace');
  });

  it('gives up on a span that stays throttled and surfaces the 429', async () => {
    const net = fakeNetwork({ logLimit: 10 });
    let attempts = 0;
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.method !== 'eth_getLogs') return net.fetchImpl(url, init);
      attempts += 1;
      return { ok: false, status: 429, headers: { get: () => null }, json: async () => ({ error: { code: 429, message: 'exceeded its compute units per second capacity' } }) };
    };
    await assert.rejects(() => probe.runProbe(config(), { fetchImpl, log: () => {}, sleep: async () => {} }), /HTTP 429 .*compute units/);
    assert.equal(attempts, 1 + 6, `expected the first attempt plus 6 retries, got ${attempts}`);
  });

  it('paces every eth_getLogs request by PARITY_LOG_PACE_MS when set, before any throttle', async () => {
    const net = fakeNetwork({ logLimit: 10 });
    const sleeps = [];
    const r = await probe.runProbe({ ...config(), logPaceMs: 100 }, { fetchImpl: net.fetchImpl, log: () => {}, sleep: async (ms) => { sleeps.push(ms); } });
    assert.equal(r.exitCode, 0);
    const logRequests = net.calls.rpc.filter((c) => c.method === 'eth_getLogs').length;
    assert.equal(sleeps.filter((ms) => ms === 100).length, logRequests - 1, 'one pace between each pair of log requests');
  });

  it('rethrows the original refusal when the stated limit is 0 instead of walking a backward range', async () => {
    // A cap of 0 would otherwise become chunk 0: the next request is fromBlock > toBlock, the
    // node answers with an unrelated "invalid range" error and the real cause is hidden.
    const net = fakeNetwork();
    const spans = [];
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.method !== 'eth_getLogs') return net.fetchImpl(url, init);
      const [{ fromBlock, toBlock }] = body.params;
      spans.push([parseInt(fromBlock, 16), parseInt(toBlock, 16)]);
      const message = parseInt(fromBlock, 16) > parseInt(toBlock, 16) ? 'invalid block range params' : 'you can make eth_getLogs requests with up to a 0 block range';
      return { ok: false, status: 400, json: async () => ({ error: { code: -32600, message } }) };
    };
    await assert.rejects(() => probe.runProbe(config(), { fetchImpl, log: () => {}, sleep: async () => {} }), /HTTP 400 .* up to a 0 block range/);
    assert.equal(spans.length, 1, `expected no request after the refusal, got ${JSON.stringify(spans)}`);
  });

  it('still fails on an HTTP 400 that does not state a block-range limit', async () => {
    const net = fakeNetwork();
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === 'eth_getLogs') return { ok: false, status: 400, json: async () => ({ error: { code: -32600, message: 'bad request' } }) };
      return net.fetchImpl(url, init);
    };
    await assert.rejects(() => probe.runProbe(config(), { fetchImpl, log: () => {}, sleep: async () => {} }), /HTTP 400/);
  });

  it('exits 1 and names every missing id when the index has gaps', async () => {
    const entities = clone(FIXTURE.entities);
    entities.payments = entities.payments.filter((p) => p.id !== '97');
    entities.promptRequests = entities.promptRequests.filter((p) => p.id !== '95');
    const net = fakeNetwork({ entities });
    const lines = [];
    const r = await probe.runProbe(config(), { fetchImpl: net.fetchImpl, log: (s) => lines.push(s), sleep: async () => {} });
    assert.equal(r.exitCode, 1);
    assert.deepEqual(r.report.gaps.map((g) => [g.kind, g.id]).sort(), [['payment-missing', '97'], ['prompt-request-missing', '95']]);
    const out = lines.join('\n');
    assert.match(out, /payment-missing.*97/);
    assert.match(out, /prompt-request-missing.*95/);
  });

  it('exits 1 naming the lag when the subgraph head never reaches TO_BLOCK', async () => {
    const net = fakeNetwork({ head: FIXTURE.toBlock - 500 });
    const lines = [];
    const r = await probe.runProbe(config(), { fetchImpl: net.fetchImpl, log: (s) => lines.push(s), sleep: async () => {} });
    assert.equal(r.exitCode, 1);
    assert.match(lines.join('\n'), /head/);
    assert.match(lines.join('\n'), new RegExp(String(FIXTURE.toBlock - 500)));
  });

  it('resolves an open TO_BLOCK to the chain head and never prints the RPC URL', async () => {
    const net = fakeNetwork();
    const lines = [];
    const r = await probe.runProbe({ ...config(), toBlock: null }, { fetchImpl: net.fetchImpl, log: (s) => lines.push(s), sleep: async () => {} });
    assert.equal(r.report.toBlock, FIXTURE.toBlock + 10);
    assert.doesNotMatch(lines.join('\n'), /secretkey/);
    assert.ok(lines.some((l) => l.includes('rpc.example')), 'the host is still named');
  });

  it('names the block when the node no longer has it (reorg) instead of dereferencing null', async () => {
    const net = fakeNetwork({ missingBlock: FIXTURE.toBlock });
    await assert.rejects(
      probe.runProbe(config(), { fetchImpl: net.fetchImpl, log: () => {}, sleep: async () => {} }),
      new RegExp(`block ${FIXTURE.toBlock} not found.*reorganised`),
    );
  });

  it('writes the JSON report when a path is given', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-'));
    const file = path.join(dir, 'parity-report.json');
    try {
      const net = fakeNetwork();
      await probe.runProbe({ ...config(), reportFile: file }, { fetchImpl: net.fetchImpl, log: () => {}, sleep: async () => {} });
      const written = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(written.exitCode, 0);
      assert.deepEqual(written.gaps, []);
      assert.equal(written.fromBlock, FIXTURE.fromBlock);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('statedLogLimit', () => {
  it('reads the cap from an Alchemy HTTP 400 body', () => {
    assert.equal(probe.statedLogLimit({ rpcError: { message: 'Under the Free tier plan, you can make eth_getLogs requests with up to a 10 block range.' } }), 10);
  });

  it("reads the cap from the public node's HTTP 200 error through the rpc() message prefix", () => {
    assert.equal(probe.statedLogLimit({ message: 'RPC eth_getLogs: eth_getLogs is limited to a 200 range' }), 200);
  });

  it('returns null for an unrecognised message and for no error at all', () => {
    assert.equal(probe.statedLogLimit({ message: 'bad request' }), null);
    assert.equal(probe.statedLogLimit({ rpcError: { code: -32600 } }), null);
    assert.equal(probe.statedLogLimit(null), null);
    assert.equal(probe.statedLogLimit(undefined), null);
  });
});
