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
 * The BotGuard challenge MUST come from the YouTube homepage (ytcfg + ytAtN),
 * not from the generic /att/get or WAA endpoints: those lack the page's
 * EVENT_ID (yt.config_), and YouTube rejects tokens minted without it. This
 * mirrors Brainicism/bgutil-ytdlp-pot-provider's 2026 homepage-challenge patch.
 *
 * Nothing here is a third-party API: the request key is YouTube's own public
 * BotGuard key.
 */

// YouTube's public BotGuard request key. Stable, and not a secret.
const REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo';
const HOMEPAGE = 'https://www.youtube.com/';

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

interface Challenge {
  program: string;
  globalName: string;
  interpreterJavascript: string;
}

let domReady = false;
let state: MinterState | null = null;
let inFlight: Promise<MinterState> | null = null;

/**
 * BotGuard's interpreter expects a browser. jsdom supplies window/document/
 * navigator, and they must live on globalThis because the interpreter attaches
 * its entry point to the global scope when evaluated.
 */
async function ensureDom(userAgent: string): Promise<void> {
  if (domReady) return;

  const mod: any = await import('jsdom');
  const JSDOM = mod.JSDOM ?? mod.default?.JSDOM;
  const ResourceLoader = mod.ResourceLoader ?? mod.default?.ResourceLoader;
  // navigator.userAgent is sourced from the ResourceLoader, so it must be a
  // ResourceLoader instance (a plain object throws "resources must be an
  // instance of ResourceLoader").
  const dom = new JSDOM('<!DOCTYPE html><html lang="en"><head></head><body></body></html>', {
    url: HOMEPAGE,
    referrer: HOMEPAGE,
    resources: ResourceLoader ? new ResourceLoader({ userAgent }) : undefined,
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

/**
 * Fetch the YouTube homepage and pull out a self-consistent (ytcfg, ytAtN)
 * challenge pair. Injects yt.config_ into the global so BotGuard's snapshot can
 * read EVENT_ID — without it YouTube rejects the resulting token.
 */
async function fetchHomepageChallenge(userAgent: string): Promise<Challenge | null> {
  const res = await fetch(HOMEPAGE, {
    headers: {
      accept: '*/*',
      'accept-language': 'en-US,en;q=0.7',
      'user-agent': userAgent,
    },
  });
  const html = await res.text();

  const ytcfgMatch = html.match(/ytcfg\.set\(([\s\S]+?)\);/);
  if (ytcfgMatch) {
    try {
      const config = JSON.parse(ytcfgMatch[1]);
      const g = globalThis as any;
      g.yt = { config_: config };
      if (g.window) g.window.yt = g.yt;
    } catch {
      // Best effort: a malformed ytcfg just means BotGuard runs without EVENT_ID.
    }
  }

  const attMatch = html.match(/window\.ytAtN\(\s*({[\s\S]*?})\s*\)/);
  if (!attMatch) return null;

  const utils: any = await import('bgutils-js/utils');
  const attData: any = utils.parseLooseJSON(attMatch[1]);
  const bg = attData?.R?.bgChallenge;
  const interpreterUrl = bg?.interpreterUrl?.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue;
  if (!bg?.program || !interpreterUrl) return null;

  const script = await fetch(`https:${interpreterUrl}`);
  const interpreterJavascript = await script.text();
  if (!interpreterJavascript) return null;

  return { program: bg.program, globalName: bg.globalName, interpreterJavascript };
}

/** Legacy fallback: generic WAA /att/get challenge. Usually rejected by YouTube. */
async function fetchWaaChallenge(): Promise<Challenge> {
  const botguard: any = await import('bgutils-js/botguard');
  const challenge = await botguard.getChallenge({
    requestKey: REQUEST_KEY,
    fetchFunction: fetch,
  });
  const interpreterJavascript =
    challenge.interpreterJavascript?.privateDoNotAccessOrElseSafeScriptWrappedValue;
  if (!interpreterJavascript) throw new Error('BotGuard challenge contained no interpreter');
  return {
    program: challenge.program,
    globalName: challenge.globalName,
    interpreterJavascript,
  };
}

async function createMinter(): Promise<MinterState> {
  const utils: any = await import('bgutils-js/utils');
  const USER_AGENT: string = utils.USER_AGENT || 'Mozilla/5.0';

  // The homepage challenge needs jsdom installed first so its script can attach.
  await ensureDom(USER_AGENT);

  const challenge =
    (await fetchHomepageChallenge(USER_AGENT).catch(() => null)) ??
    (await fetchWaaChallenge());

  // Evaluate the VM; it registers itself on globalThis under challenge.globalName.
  // eslint-disable-next-line no-new-func
  new Function(challenge.interpreterJavascript)();

  const botguard: any = await import('bgutils-js/botguard');
  const webpo: any = await import('bgutils-js/webpo');

  const client = await botguard.BotGuardClient.create({
    program: challenge.program,
    globalName: challenge.globalName,
    globalObject: globalThis,
  });

  // The VM writes its minter factory into this array as a side effect.
  const webPoSignalOutput: any[] = [];
  const botguardResponse = await client.snapshot({ webPoSignalOutput });

  const res = await fetch(utils.buildURL('GenerateIT'), {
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
