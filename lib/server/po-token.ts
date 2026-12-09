/**
 * Server-only Proof-of-Origin (PO) token generator.
 *
 * Since 2025/2026 YouTube refuses player requests coming from datacenter IPs
 * ("Sign in to confirm you're not a bot") unless they carry a PO token. The
 * token is produced in two stages:
 *
 *   1. Run BotGuard's obfuscated VM (needs a browser-like global → jsdom) to get
 *      a snapshot, exchange it for an integrity token (valid ~12h).
 *   2. Mint a short PO token locally from that integrity token, bound to a
 *      content string (a video id or the session's visitorData).
 *
 * Steps 1 is expensive (~1-2s) but cached for ~80% of the TTL, so warm
 * serverless invocations reuse it. Nothing here is a third-party API: the
 * request key is YouTube's own public BotGuard key.
 */

// YouTube's public BotGuard request key. Stable, and not a secret.
const REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo';

interface Minter {
  mintAsWebsafeString(binding: string): Promise<string>;
}

interface BotGuardVm {
  shutdown(): Promise<void>;
}

interface MinterState {
  minter: Minter;
  vm: BotGuardVm;
  expiresAt: number;
}

let domReady = false;
let state: MinterState | null = null;
let inFlight: Promise<MinterState> | null = null;

/**
 * BotGuard's interpreter expects a browser. jsdom supplies window/document/
 * navigator, and they must live on globalThis because the interpreter attaches
 * its entry point to the global scope when evaluated.
 */
async function ensureDom(): Promise<void> {
  if (domReady) return;

  const mod: any = await import('jsdom');
  const JSDOM = mod.JSDOM ?? mod.default?.JSDOM;
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', {
    url: 'https://www.youtube.com/',
    referrer: 'https://www.youtube.com/',
  });

  const g = globalThis as any;
  g.window = dom.window;
  g.document = dom.window.document;
  g.location = dom.window.location;
  g.origin = dom.window.origin;

  // navigator is read-only on modern Node, so define rather than assign.
  if (!g.navigator) {
    Object.defineProperty(globalThis, 'navigator', {
      value: dom.window.navigator,
      configurable: true,
    });
  }

  domReady = true;
}

async function createMinter(): Promise<MinterState> {
  await ensureDom();

  const botguard: any = await import('bgutils-js/botguard');
  const webpo: any = await import('bgutils-js/webpo');
  const utils: any = await import('bgutils-js/utils');

  const challenge = await botguard.getChallenge({
    requestKey: REQUEST_KEY,
    fetchFunction: fetch,
  });

  const interpreter =
    challenge.interpreterJavascript?.privateDoNotAccessOrElseSafeScriptWrappedValue;
  if (!interpreter) throw new Error('BotGuard challenge contained no interpreter');

  // Evaluate the VM; it registers itself on globalThis under challenge.globalName.
  // eslint-disable-next-line no-new-func
  new Function(interpreter)();

  const client = await botguard.BotGuardClient.create({
    program: challenge.program,
    globalName: challenge.globalName,
    globalObject: globalThis,
  });

  // The VM writes its minter factory into this array as a side effect.
  const webPoSignalOutput: any[] = [];
  const botguardResponse = await client.snapshot({ webPoSignalOutput });

  const res = await fetch(utils.buildURL('GenerateIT', false), {
    method: 'POST',
    headers: utils.getHeaders(),
    body: JSON.stringify([REQUEST_KEY, botguardResponse]),
  });
  if (!res.ok) throw new Error(`GenerateIT responded ${res.status}`);

  // Protobuf-over-JSON: [integrityToken, ttlSecs, refreshThreshold, fallback]
  const [integrityToken, ttlSeconds = 3600] = (await res.json()) as [string, number];
  if (!integrityToken) throw new Error('GenerateIT returned no integrity token');

  const minter = await webpo.WebPoMinter.create(
    { integrityToken, estimatedTtlSecs: ttlSeconds },
    webPoSignalOutput
  );

  // Refresh at 80% of TTL so we never mint with a nearly-expired token.
  return {
    minter,
    vm: client,
    expiresAt: Date.now() + ttlSeconds * 1000 * 0.8,
  };
}

/**
 * Mint a PO token bound to `binding` (a video id or a visitorData string).
 * Lazily initialises the BotGuard VM and reuses it across warm invocations.
 */
export async function mintPoToken(binding: string): Promise<string> {
  if (!binding) throw new Error('PO token binding is empty');

  if (!state || state.expiresAt <= Date.now()) {
    const previous = state;
    // Collapse concurrent initialisation into a single BotGuard run.
    inFlight ??= createMinter()
      .then((next) => {
        // Retire the superseded VM only once its replacement is live: the
        // minter closes over the running VM, so the VM must outlive it.
        if (previous) void previous.vm.shutdown().catch(() => {});
        state = next;
        return next;
      })
      .finally(() => {
        inFlight = null;
      });
    await inFlight;
  }

  return state!.minter.mintAsWebsafeString(binding);
}
