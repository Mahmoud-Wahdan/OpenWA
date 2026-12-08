/**
 * Make whatsapp-web.js readiness observable.
 *
 * whatsapp-web.js 1.34.8 runs its entire post-auth pipeline — LoadUtils, ClientInfo,
 * attachEventListeners (the page->Node message bridge), and the `ready` emit — inside a callback
 * fired by the page-side `change:hasSynced`. attachEventListeners can throw partway (a transient
 * page evaluate failure); the rejection is swallowed inside the exposed-function binding, `ready`
 * never fires, and nothing records that the message bridge is dead — while sends still work, so the
 * session looks merely quiet. Observed live.
 *
 * (Until 1.34.7 the callback also never ran when a warm profile reached hasSynced=true before the
 * listener attached, because only the edge was subscribed. 1.34.8 fires it once on the level as
 * well, so this patcher no longer carries that repair.)
 *
 * One group of transforms (all-or-nothing):
 *  - initialize `eventsAttached = false` on the client, so the flag's absence (an unpatched tree)
 *    is distinguishable from "attach has not completed";
 *  - set `eventsAttached = true` only AFTER attachEventListeners resolves, giving the adapter a
 *    truthful completion marker (the adapter treats `undefined` as "marker unsupported" and keeps
 *    its old behaviour);
 *  - reset `eventsAttached = false` when the callback starts attaching for a page that does not
 *    have the helpers yet. The library re-runs inject() on every main-frame navigation and the new
 *    page walks the whole pipeline again, so without the reset a re-attach that fails would leave
 *    the previous page's `true` and the marker would vouch for a bridge the page does not have;
 *  - number each inject() (`injectGeneration`, one per page load) and run one attach per page: a
 *    second post-auth callback for the page an attach is already running on returns, and the
 *    running attach emits `ready` itself. Two at once exposed every bridge function twice;
 *  - record the attach in `attachDiagnostics`: the step it reached (load_utils, wait_helpers,
 *    client_info, attach_listeners, attached), timing, the page's build and, for a failed step, the
 *    error's name and message. The library swallows that error inside the exposed-function binding,
 *    so this record is the only diagnosis the adapter can report. The error is rethrown unchanged.
 *
 * The source transform is deliberately exact and self-disabling: an unknown shape fails the build
 * instead of silently shipping without the fix, matching the sibling patchers. The file is written
 * once, after the whole group resolves. A tree the previous release patched (its three marker edits,
 * LEGACY_EDITS) is first returned to the pristine text those edits replaced, then patched as one.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { writeFileAtomic } = require('./atomic-write');

const DEFAULT_WWJS = path.join(__dirname, '..', 'node_modules', 'whatsapp-web.js');
const CLIENT_PATH = path.join('src', 'Client.js');

const FLAG_INIT_FIND = `        this.currentIndexHtml = null;
        this.lastLoggedOut = false;`;

const FLAG_INIT_REPLACE = `        this.currentIndexHtml = null;
        this.lastLoggedOut = false;
        // Set true only after attachEventListeners() resolves; the message bridge is not
        // trustworthy before that, even when the page itself reports CONNECTED.
        this.eventsAttached = false;`;

const INJECT_GENERATION_FIND = `    async inject() {
        // Cancel any previous inject still running`;

const INJECT_GENERATION_REPLACE = `    async inject() {
        // One per page load: the attach below runs once per generation.
        this.injectGeneration = (this.injectGeneration || 0) + 1;
        // Cancel any previous inject still running`;

const PAGE_RESET_FIND = `                    if (!injected) {`;

const PAGE_RESET_REPLACE = `                    if (!injected) {
                        // One attach per page: a second post-auth callback for this page would expose every bridge
                        // function twice. It leaves the page alone, marker included: the attach it found running
                        // emits \`ready\` itself when it resolves, and one that resolved already has.
                        const attachGeneration = this.injectGeneration;
                        if (this.attachClaimed === attachGeneration) return;
                        this.attachClaimed = attachGeneration;
                        // A page without the helpers walks the pipeline from the start: what the previous page
                        // attached says nothing about this one. True again only once this attach resolves.
                        this.eventsAttached = false;
                        // The binding swallows a failed step, so this record is the only evidence of which one failed.
                        const diagnostics = {
                            generation: attachGeneration,
                            webVersion: version,
                            stage: 'load_utils',
                            startedAt: Date.now(),
                            finishedAt: null,
                            error: null,
                        };
                        this.attachDiagnostics = diagnostics;
                        try {`;

const STAGE_WAIT_FIND = `                        await this.pupPage
                            .waitForFunction(
                                'typeof window.WWebJS !== "undefined"',`;

const STAGE_WAIT_REPLACE = `                        diagnostics.stage = 'wait_helpers';
${STAGE_WAIT_FIND}`;

const STAGE_INFO_FIND = `                        this.info = new ClientInfo(`;

const STAGE_INFO_REPLACE = `                        diagnostics.stage = 'client_info';
${STAGE_INFO_FIND}`;

const STAGE_ATTACH_FIND = `                        this.interface = new InterfaceController(this);`;

const STAGE_ATTACH_REPLACE = `${STAGE_ATTACH_FIND}
                        diagnostics.stage = 'attach_listeners';`;

const ATTACH_MARK_FIND = `                        await this.attachEventListeners();
                    }`;

const ATTACH_MARK_REPLACE = `                        await this.attachEventListeners();
                        this.eventsAttached = true;
                        diagnostics.stage = 'attached';
                        diagnostics.finishedAt = Date.now();
                        } catch (err) {
                            diagnostics.finishedAt = Date.now();
                            diagnostics.error = {
                                name: err instanceof Error ? err.name : typeof err,
                                message: String(err instanceof Error ? err.message : err).slice(0, 300),
                            };
                            // A failed attach leaves the page to whatever runs next on it.
                            if (this.attachClaimed === attachGeneration) this.attachClaimed = null;
                            throw err;
                        }
                    }`;

// In file order. Each replacement contains its own find, which isApplied and the apply loop rely on.
const EDITS = [
  { find: FLAG_INIT_FIND, replace: FLAG_INIT_REPLACE },
  { find: INJECT_GENERATION_FIND, replace: INJECT_GENERATION_REPLACE },
  { find: PAGE_RESET_FIND, replace: PAGE_RESET_REPLACE },
  { find: STAGE_WAIT_FIND, replace: STAGE_WAIT_REPLACE },
  { find: STAGE_INFO_FIND, replace: STAGE_INFO_REPLACE },
  { find: STAGE_ATTACH_FIND, replace: STAGE_ATTACH_REPLACE },
  { find: ATTACH_MARK_FIND, replace: ATTACH_MARK_REPLACE },
];

// What the previous release of this patcher wrote: the three marker edits alone.
const LEGACY_EDITS = [
  { find: FLAG_INIT_FIND, replace: FLAG_INIT_REPLACE },
  {
    find: ATTACH_MARK_FIND,
    replace: `                        await this.attachEventListeners();
                        this.eventsAttached = true;
                    }`,
  },
  {
    find: PAGE_RESET_FIND,
    replace: `                    if (!injected) {
                        // A page without the helpers walks the pipeline from the start: what the previous page
                        // attached says nothing about this one. True again only once this attach resolves.
                        this.eventsAttached = false;`,
  },
];

function occurrences(source, needle) {
  return source.split(needle).length - 1;
}

/** Every edit of the group applied exactly once, with no unpatched find left beside it. */
function carries(source, edits) {
  return edits.every(
    edit =>
      occurrences(source, edit.replace) === 1 && occurrences(source.split(edit.replace).join(''), edit.find) === 0,
  );
}

/**
 * A tree the previous release patched, returned to the pristine text its edits replaced; any other tree as it is.
 * The current form also carries the legacy flag-init and reset text, but never the legacy attach mark, whose closing
 * brace follows the flag directly, so it is not mistaken for the legacy one.
 */
function withoutLegacyEdits(source) {
  if (!carries(source, LEGACY_EDITS) || carries(source, EDITS)) return { source, upgraded: false };
  return {
    source: LEGACY_EDITS.reduce((text, edit) => text.replace(edit.replace, edit.find), source),
    upgraded: true,
  };
}

/**
 * The stand-down branch below as a predicate, for the startup guard (engine-patch-status.ts).
 * Finds are counted with the replacements removed for the reason the apply loop documents: each
 * replacement contains its own find. Unreadable reads as applied, since a tree we cannot inspect
 * is not evidence of a broken one.
 */
function isApplied(wwjsDir = DEFAULT_WWJS) {
  try {
    return carries(fs.readFileSync(path.join(wwjsDir, CLIENT_PATH), 'utf8'), EDITS);
  } catch {
    return true;
  }
}

function applyReadySyncPatch(wwjsDir = DEFAULT_WWJS) {
  const clientFile = path.join(wwjsDir, CLIENT_PATH);
  if (!fs.existsSync(clientFile)) {
    throw new Error(`whatsapp-web.js Client.js not found at ${clientFile}`);
  }

  const { source: start, upgraded } = withoutLegacyEdits(fs.readFileSync(clientFile, 'utf8'));
  let source = start;
  const replaces = EDITS.map(edit => occurrences(source, edit.replace));
  // Each replacement CONTAINS its find (the edits append lines), so a find counted on the raw
  // source would still be 1 after patching. Count finds with the replacements removed, so a
  // patched file reads as find=0/replace=1 and a genuinely half-patched one still refuses.
  const finds = EDITS.map(edit => occurrences(source.split(edit.replace).join(''), edit.find));

  if (finds.every(count => count === 0) && replaces.every(count => count === 1)) {
    return { skipped: true, reason: 'installed whatsapp-web.js already carries the ready-sync repair' };
  }
  // Applied from nothing: anything else is a shape this patcher was not written for.
  if (finds.every(count => count === 1) && replaces.every(count => count === 0)) {
    for (const edit of EDITS) {
      source = source.replace(edit.find, edit.replace);
    }
    writeFileAtomic(clientFile, source);
    return {
      skipped: false,
      note: upgraded
        ? 'readiness marker upgraded with attach diagnostics and the one-attach-per-page guard'
        : 'readiness marker applied',
    };
  }
  throw new Error(
    `unsupported Client.js shape (unpatched: ${finds.join(',')}, patched: ${replaces.join(',')}); ` +
      're-evaluate the ready-sync repair against the installed whatsapp-web.js',
  );
}

function run() {
  const bestEffort = process.argv.includes('--best-effort');
  try {
    const result = applyReadySyncPatch();
    console.log(`patch-wwebjs-ready-sync: ${result.skipped ? `skipped — ${result.reason}` : result.note}`);
  } catch (error) {
    if (bestEffort) {
      console.warn(`patch-wwebjs-ready-sync: skipped — ${error.message}`);
      return;
    }
    console.error(`patch-wwebjs-ready-sync: ${error.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) run();

module.exports = {
  applyReadySyncPatch,
  isApplied,
  EDITS,
  LEGACY_EDITS,
  FLAG_INIT_FIND,
  FLAG_INIT_REPLACE,
  ATTACH_MARK_FIND,
  ATTACH_MARK_REPLACE,
  PAGE_RESET_FIND,
  PAGE_RESET_REPLACE,
};
