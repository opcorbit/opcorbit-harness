/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type BrowserOpsDrawerEvent,
  BrowserOpsEngine,
  BrowserOpsEventEmitter,
  createBrowserOpsToolExecutor,
  REDACTED_VALUE,
} from '../src/index.ts';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function listPngFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  const walk = (curr: string): void => {
    for (const entry of fs.readdirSync(curr, { withFileTypes: true })) {
      const full = path.join(curr, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.png')) results.push(full);
    }
  };
  walk(dir);
  return results;
}

describe('browser_grab_element — Real Playwright E2E (NEG-G1..NEG-G4, Zero Mocks)', () => {
  // Dynamically assembled synthetic secrets to maintain gitleaks=0
  const synthJwt = [
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    'eyJzdWIiOiJncmFiLWUyZS10ZW5hbnQtMDAxIn0',
    'c2lnbmF0dXJlX2dyYWJfZTJlX3N5bnRoXzAwMQ',
  ].join('.');
  const synthSkLive = ['sk', 'live', 'grab', 'synthetic9988'].join('-');
  const synthSkLiveAlt = ['sk', 'live', 'grab', 'alternate7766'].join('-');
  const synthPwd = ['Top', 'Secret', 'Pass', '9911!'].join('_');
  const synthDataTok = ['tok', 'attr', 'secret', '5544'].join('_');
  const synthDataSec = ['sec', 'attr', 'value', '6655'].join('_');
  const synthDataCk = ['ck', 'attr', 'value', '7766'].join('_');
  const synthRawSpanSecret = ['custom', 'erp', 'raw', 'secret', '999'].join('-');
  const synthShadowSecret = ['shadow', 'pwd', 'secret', '3344'].join('_');
  const synthShadowSecretAlt = ['shadow', 'pwd', 'secret', '9988'].join('_');
  const synthSelSecret = ['sel', 'input', 'secret', '2233'].join('_');
  const synthR1Raw = ['RAW', 'SEC', 'AAAA', '1111'].join('_');
  const synthR1RawAlt = ['RAW', 'SEC', 'ZZZZ', '9999'].join('_');
  const synthR1SubstrTok = ['sub', 'tok', 'leak', '8844'].join('_');
  const synthR1Code = ['ORD', 'SECRET', '4455'].join('-');
  const synthR1Sid = ['SID', 'SECRET', '6677'].join('-');
  const synthR2Before = ['sk', 'live', 'before', 'aaaa1111'].join('-');
  const synthR2After = ['sk', 'live', 'afterx', 'aaaa1111'].join('-');
  const synthR2Dc = ['sk', 'live', 'dcover', 'aaaa1111'].join('-');
  const synthR2Osh = ['sk', 'live', 'oshdir', 'aaaa1111'].join('-');
  const synthR2Closed = ['Closed', 'Overflow', 'Tok', '1111'].join('_');
  const synthR2Nested = ['Nested', 'Closed', 'Tok', '2222'].join('_');
  const synthR3Rt2Raw = ['RAW', 'RT2', 'AAAA', '1111'].join('_');
  const synthR3PseudoAttr = ['RAW', 'PSEC', 'AAAA', '1111'].join('_');
  const synthR3PadTop = ['sk', 'live', 'ptop', 'aaaa1111'].join('-');
  const synthR3PadLeft = ['sk', 'live', 'padd', 'aaaa1111'].join('-');
  const synthR3BorderLeft = ['sk', 'live', 'brdr', 'aaaa1111'].join('-');
  const synthR3Marker = ['sk', 'live', 'marker', 'aaaa1111'].join('-');
  const synthR3SubMarker = ['sk', 'live', 'submark', 'aaaa1111'].join('-');
  const synthR4Aftb = ['sk', 'live', 'aftb', 'aaaa1111'].join('-');
  const synthR4AftbRaw = ['RAW', 'AFTB', 'AAAA', '1111'].join('_');
  const synthR4Sticky = ['sk', 'live', 'stky', 'aaaa1111'].join('-');
  const synthR4Pren = ['sk', 'live', 'pren', 'aaaa1111'].join('-');
  const synthR4NegInd = ['sk', 'live', 'nind', 'aaaa1111'].join('-');
  const synthR4SibNew = ['sk', 'live', 'snew', 'aaaa1111'].join('-');
  const synthOtp = '847291';
  const synthCaptchaOtp = '619482';

  let server: http.Server;
  let port = 0;
  let baseUrl = '';
  let tmpDir = '';

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-grab-e2e-'));
    server = http.createServer((req, res) => {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (parsed.pathname === '/grab-suite') {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'set-cookie': 'grab_session=profile-ok; Path=/; Max-Age=86400',
        });
        res.end(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Grab Element Fixture</title>
  <style>
    body { margin: 0; padding: 20px; font-family: sans-serif; height: 2200px; }
    .box { margin: 12px 0; padding: 12px; border: 1px solid #cbd5e1; width: 420px; }
    #above-fold-card { position: absolute; left: 20px; top: 20px; width: 260px; height: 70px; background: #e0f2fe; }
    #below-fold-card { position: absolute; left: 20px; top: 1200px; width: 260px; height: 70px; background: #dcfce7; }
    #offscreen-neg { position: absolute; left: -5000px; top: 100px; width: 120px; height: 40px; }
    #flow-area { margin-top: 120px; }
  </style>
</head>
<body>
  <div id="above-fold-card" role="region" aria-label="Above Fold Card">
    <h3>Order Alpha</h3>
    <button id="save-action-btn" data-testid="save-action" aria-describedby="save-desc">Save Order</button>
    <span id="save-desc">Saves draft order safely</span>
  </div>

  <div id="flow-area">
    <div class="box">
      <label for="pwd-field">Account Password</label>
      <input id="pwd-field" type="password" name="password" placeholder="Enter password" aria-valuetext="pwd-val-hidden" />
      <input id="empty-pwd" type="password" name="confirm_password" />
    </div>

    <div class="box">
      <div id="attr-token-el" data-token="${synthDataTok}" data-secret="${synthDataSec}" data-cookie="${synthDataCk}">
        Token Holder
      </div>
      <input id="otp-input" type="text" autocomplete="one-time-code" aria-label="SMS OTP" />
      <a id="auth-link" href="https://portal.opcorbit.test/cb?access_token=${synthJwt}&tab=1"
         style="background-image: url('https://cdn.opcorbit.test/bg.png?token=${synthDataTok}')"
         srcset="https://cdn.opcorbit.test/a.png?api_key=${synthDataSec} 1x">
        Open Portal
      </a>
    </div>

    <div id="card-order-box" class="box">
      <p>Order Header</p>
      <span id="api-secret">${synthRawSpanSecret}</span>
    </div>

    <div id="card-login-panel" class="box">
      <p>Credential Panel</p>
      <input id="card-pwd" type="password" name="card_password" />
    </div>

    <div id="card-shadow-panel" class="box">
      <p>Shadow Container</p>
      <div id="shadow-host"></div>
    </div>

    <div id="card-shadow-safe" class="box">
      <div id="safe-shadow-host"></div>
    </div>

    <div id="card-iframe" class="box">
      <p>Embedded Frame</p>
      <iframe id="child-iframe" src="about:blank" width="100" height="40"></iframe>
    </div>

    <div id="card-canvas" class="box">
      <p>Canvas Area</p>
      <canvas id="child-canvas" width="120" height="40"></canvas>
    </div>

    <div id="card-live-val" class="box">
      <span>Live Input:</span>
      <input id="plain-live-input" type="text" name="plain_note" />
    </div>

    <div id="card-split-panel" class="box">
      <span id="split-a"></span><span id="split-b"></span>
    </div>

    <div id="echo-wrapper" class="box">
      <span>Echoed:</span>
      <span id="otp-echo"></span>
    </div>

    <div id="ce-upper" contenteditable="TRUE" aria-label="Secret Key">Z9Q</div>

    <div id="card-labelled-panel" class="box" aria-labelledby="api-secret">Safe Body</div>

    <div id="card-pattern-only" class="box">
      <p>Plain Panel</p>
      <span id="plain-note">${synthSkLive}</span>
    </div>

    <div id="hidden-box" style="display: none;">Hidden Non-Sensitive Text</div>

    <button class="dup-item" id="dup-1">Item One</button>
    <button class="dup-item" id="dup-2">Item Two</button>
    <button id="sel-secret-btn" data-token="${synthSelSecret}">Token Button</button>
  </div>

  <div id="below-fold-card" role="region" aria-label="Below Fold Card">
    Below Fold Order #8821
  </div>

  <div id="offscreen-neg">Offscreen Left</div>

  <script>
    const sh = document.getElementById('shadow-host').attachShadow({ mode: 'open' });
    sh.innerHTML = '<div class="sh-wrap"><input id="sh-pwd" type="password" value="${synthShadowSecret}" /><span id="sh-secret">${synthShadowSecret}</span></div>';

    const safeSh = document.getElementById('safe-shadow-host').attachShadow({ mode: 'open' });
    safeSh.innerHTML = '<button id="safe-sh-btn">Shadow Confirm</button>';

    document.getElementById('plain-live-input').value = '${synthSkLive}';
    document.getElementById('card-pwd').value = '${synthPwd}';

    // Split secret across sibling spans to verify joined-text fail-closed masking
    document.getElementById('split-a').textContent = '${synthSkLive.slice(0, 10)}';
    document.getElementById('split-b').textContent = '${synthSkLive.slice(10)}';

    document.getElementById('otp-input').addEventListener('input', (e) => {
      document.getElementById('otp-echo').textContent = 'OTP=' + e.target.value;
    });
  </script>
</body>
</html>`);
        return;
      }

      if (parsed.pathname === '/grab-r1-regression') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Grab R1 Regression Fixture</title>
  <style>
    body { margin: 0; padding: 20px; font-family: "Courier New", monospace; }
    .card { margin: 14px 0; padding: 12px; border: 1px solid #94a3b8; width: 460px; position: relative; }
  </style>
</head>
<body>
  <!-- PR3B2-N01 (4 bypasses) -->
  <div id="card-dc" class="card">
    <p>DC Header</p>
    <div id="api-secret-dc" style="display: contents"><span id="dc-val" style="display:inline-block;width:280px;">${synthR1Raw}</span></div>
  </div>

  <div id="card-select-opt" class="card">
    <p>Select Header</p>
    <select id="env-sel" style="width: 300px; font-family: monospace;">
      <option id="env-opt" value="prod" selected>${synthSkLive}</option>
    </select>
  </div>

  <div id="card-zero-h" class="card" style="height: 60px;">
    <div id="api-secret-zero" style="height: 0; overflow: visible;"><span id="zero-val">${synthR1Raw}</span></div>
  </div>

  <div id="card-abs-child" class="card" style="height: 70px;">
    <div id="api-secret-abs" style="width: 10px; height: 10px;"><span id="abs-val" style="position: absolute; left: 60px; top: 30px;">${synthR1Raw}</span></div>
  </div>

  <!-- Bugbot #5112779425: non-descendant absolute sensitive element overlapping target clip -->
  <div style="position: relative; width: 480px; height: 90px; margin: 14px 0;">
    <div id="overlap-target-card" style="width: 460px; height: 80px; padding: 10px; border: 1px solid #64748b; background: #f8fafc;">
      <span>Clean Target Background</span>
    </div>
    <input id="overlapping-pwd" type="password" value="${synthPwd}" style="position: absolute; left: 180px; top: 20px; width: 160px; height: 26px;" />
  </div>

  <!-- PR3B2-N02 + Bugbot #5112779440: painted placeholder & broken img alt -->
  <div id="card-ph" class="card">
    <input id="plain-ph" type="text" placeholder="${synthSkLive}" style="width: 320px; font-family: monospace;" />
  </div>
  <div id="card-broken-img" class="card">
    <img id="broken-img" src="http://127.0.0.1:1/404.png" alt="${synthSkLive}" width="260" height="36" />
  </div>

  <!-- PR3B2-N03: straddled boundary secret with repeated tail substring -->
  <div id="card-straddle-dup" class="card">
    <span>Order 123456</span><span id="sd-p1"></span><span id="sd-p2">123456</span>
  </div>

  <!-- PR3B2-N04: non-contenteditable sensitive display ancestors + negative control <form id="password-form"> -->
  <div id="card-inline-wrap" class="card">
    <span id="api-secret-span"><b id="inner-bold">${synthR1Raw}</b></span>
  </div>
  <div id="api-secret-box" class="card" aria-label="API Secret">
    <code id="inner-code">${synthR1Raw}</code>
  </div>
  <form id="password-form" class="card">
    <input id="form-pwd" type="password" value="${synthPwd}" />
    <button id="ok-btn" type="button">Continue</button>
  </form>

  <!-- PR3B2-N05 + G01 + G05: closed shadow DOM + video -->
  <div id="card-closed-sh" class="card">
    <p>Closed Shadow Card</p>
    <div id="closed-sh-host" style="width: 240px; height: 32px;"></div>
  </div>
  <div style="position: relative; width: 480px; height: 70px; margin: 14px 0;">
    <div id="overlap-closed-target" style="width: 460px; height: 60px; border: 1px solid #64748b;">Under Closed Host</div>
    <div id="overlap-closed-host" style="position: absolute; left: 120px; top: 10px; width: 160px; height: 30px;"></div>
  </div>
  <div id="card-video" class="card">
    <p>Video Box</p>
    <video id="sample-video" width="160" height="40"></video>
  </div>

  <!-- PR3B2-N06: iframe srcdoc sensitive HTML -->
  <iframe id="srcdoc-frame" srcdoc="<input type='password' value='${synthR1Raw}'>"></iframe>

  <!-- Bugbot #5112779449: non-URL attributes with relative URLs + benign question -->
  <div id="rel-attr-el" class="card"
       data-next="login?code=${synthR1Code}&amp;tab=1"
       data-back="../cb?sid=${synthR1Sid}"
       data-help="Need help? Email us"
       title="Key ${synthSkLive}">
    Relative Attr Check
  </div>

  <!-- PR3B2-N09: multiple label[for] + aria-labelledby must merge without masking sensitive label -->
  <div class="card">
    <label for="multi-lbl-inp">Info</label>
    <span id="otp-title">Verification OTP</span>
    <input id="multi-lbl-inp" type="text" aria-labelledby="otp-title" value="556677" />
  </div>

  <script>
    document.getElementById('sd-p1').textContent = ['sk', 'live', 'abc123'].join('-');
    const c1 = document.getElementById('closed-sh-host').attachShadow({ mode: 'closed' });
    c1.innerHTML = '<input type="password" value="${synthPwd}" /><span>${synthR1Raw}</span>';
    const c2 = document.getElementById('overlap-closed-host').attachShadow({ mode: 'closed' });
    c2.innerHTML = '<span>${synthR1Raw}</span>';
  </script>
</body>
</html>`);
        return;
      }

      if (parsed.pathname === '/grab-r2-regression') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Grab R2 Regression Fixture</title>
  <style>
    body { margin: 0; padding: 20px; font-family: "Courier New", monospace; }
    .lane { position: relative; width: 520px; height: 80px; margin: 16px 0; }
    .target { width: 420px; height: 60px; padding: 8px; border: 1px solid #64748b; background: #f8fafc; box-sizing: border-box; }
    #ov-before::before { content: "${synthR2Before}"; display: block; color: #111827; }
    #ov-after::after { content: "${synthR2After}"; display: block; color: #111827; }
    #ov-before-overflow::before { content: "${synthR2Before}"; white-space: nowrap; }
    #ov-vis-hidden-pseudo { visibility: hidden; }
    #ov-vis-hidden-pseudo::before { visibility: visible; content: "${synthR2Before}"; display: block; color: #111827; }
    #plain-sub-before::before { content: "${synthR2Before}"; }
  </style>
</head>
<body>
  <!-- Clean negative control at top: must NOT be suppressed by distant ::before/::after secrets -->
  <div class="lane">
    <button id="r2-clean-btn" type="button" style="width: 180px; height: 40px;">Clean R2 Action</button>
  </div>

  <!-- 1a. Overflowing neighbor text (5px box outside clip, overflow:visible; white-space:nowrap crossing target) -->
  <div class="lane">
    <span id="ov-overflow-neighbor" style="position:absolute; left:0; top:20px; width:5px; height:20px; overflow:visible; white-space:nowrap;">${synthSkLive}</span>
    <div id="ov-target-overflow" class="target" style="position:absolute; left:40px; top:10px;">Clean Overflow Target</div>
  </div>

  <!-- 1b. Overflowing neighbor inside sensitive ancestor (unpatterned raw secret) -->
  <div class="lane">
    <div id="api-secret-ov-wrap" style="position:absolute; left:0; top:20px; width:5px; height:20px; overflow:visible;">
      <span id="ov-wrap-child" style="display:inline-block; width:5px; height:20px; overflow:visible; white-space:nowrap;">${synthR1Raw}</span>
    </div>
    <div id="ov-target-wrap" class="target" style="position:absolute; left:40px; top:10px;">Clean Wrapped Overflow Target</div>
  </div>

  <!-- 2a. Zero-height (height:0; overflow:visible) overlapping direct text -->
  <div class="lane">
    <div id="ov-target-zero-direct" class="target" style="position:absolute; left:20px; top:10px;">Clean Zero Height Target</div>
    <div id="api-secret-ov-zero" style="position:absolute; left:100px; top:22px; height:0; overflow:visible;">${synthR1Raw}</div>
  </div>

  <!-- 2b. display:contents overlapping direct text (sensitive id) -->
  <div class="lane">
    <div id="ov-target-dc-id" class="target" style="position:absolute; left:20px; top:10px;">Clean DC Id Target</div>
    <div style="position:absolute; left:80px; top:22px;"><span id="api-secret-ov-dc" style="display:contents;">${synthR1Raw}</span></div>
  </div>

  <!-- 2c. display:contents overlapping direct text (pattern-only, no sensitive id — Grok PR3B2-R2-G02) -->
  <div class="lane">
    <div id="ov-target-dc-pattern" class="target" style="position:absolute; left:20px; top:10px;">Clean DC Pattern Target</div>
    <div id="dc-overlap-parent" style="position:absolute; left:80px; top:22px;"><div id="dc-overlap-contents" style="display:contents;">${synthR2Dc}</div></div>
  </div>

  <!-- 3. Overlapping <select><option> sensitive text -->
  <div class="lane">
    <div id="ov-target-select" class="target" style="position:absolute; left:20px; top:10px;">Clean Select Overlap Target</div>
    <select id="ov-select" style="position:absolute; left:120px; top:18px; width:280px; font-family: monospace;">
      <option id="ov-select-opt" value="prod" selected>${synthSkLive}</option>
    </select>
  </div>

  <!-- 4a. Non-ancestor open shadowRoot direct text overlapping target -->
  <div class="lane">
    <div id="ov-target-osh" class="target" style="position:absolute; left:20px; top:10px;">Clean Open Shadow Target</div>
    <div id="ov-osh-host" style="position:absolute; left:80px; top:22px; width:300px; height:24px;"></div>
  </div>

  <!-- 4b. Target ancestor open shadowRoot direct text overlapping slotted target -->
  <div class="lane">
    <div id="anc-osh-host" style="position:relative; width:440px; height:64px;">
      <div id="anc-osh-target" class="target" style="margin-top:-18px;">Slotted Ancestor Target</div>
    </div>
  </div>

  <!-- 5a. Non-descendant ::before pseudo-element secret overlapping target (Grok PR3B2-R2-G01) -->
  <div class="lane">
    <div id="before-target" class="target" style="position:absolute; left:20px; top:10px;">Safe Before Target</div>
    <div id="ov-before" style="position:absolute; left:80px; top:20px; width:260px; height:24px;"></div>
  </div>

  <!-- 5b. Non-descendant ::after pseudo-element secret overlapping target (Grok PR3B2-R2-G01) -->
  <div class="lane">
    <div id="after-target" class="target" style="position:absolute; left:20px; top:10px;">Safe After Target</div>
    <div id="ov-after" style="position:absolute; left:80px; top:20px; width:260px; height:24px;"></div>
  </div>

  <!-- 5c. Non-descendant ::before overflowing from 5px box outside clip -->
  <div class="lane">
    <div id="ov-before-overflow" style="position:absolute; left:0; top:20px; width:5px; height:20px; overflow:visible;"></div>
    <div id="before-overflow-target" class="target" style="position:absolute; left:40px; top:10px;">Safe Before Overflow Target</div>
  </div>

  <!-- 5e. visibility:hidden element with visibility:visible ::before secret overlapping target -->
  <div class="lane">
    <div id="vis-hidden-pseudo-target" class="target" style="position:absolute; left:20px; top:10px;">Safe Vis Hidden Pseudo Target</div>
    <div id="ov-vis-hidden-pseudo" style="position:absolute; left:80px; top:20px; width:260px; height:24px;"></div>
  </div>

  <!-- 5d. Subtree descendant ::before pseudo-element secret -->
  <div id="sub-before-card" class="target" style="margin: 16px 0;">
    <span id="plain-sub-before">Subtree Prefix</span>
  </div>

  <!-- 7. Refined container ancestor propagation (PR3B2-R2-03 + Bugbot #5112904604) -->
  <section id="api-secret-sec" style="padding: 8px; border: 1px solid #cbd5e1; margin: 12px 0; width: 420px;">
    <p id="sec-p">${synthR1Raw}</p>
    <button id="r2-sec-copy-btn" type="button">Copy</button>
  </section>

  <table style="border-collapse: collapse; margin: 12px 0; width: 420px;">
    <tbody>
      <tr aria-label="API Secret">
        <td id="sec-td" style="padding: 6px; border: 1px solid #cbd5e1;">${synthR1Raw}</td>
      </tr>
    </tbody>
  </table>

  <article id="api-secret-art" style="padding: 8px; border: 1px solid #cbd5e1; margin: 12px 0; width: 420px;">
    <span id="sec-art-span">${synthR1Raw}</span>
  </article>

  <fieldset id="api-secret-fs" style="padding: 8px; margin: 12px 0; width: 420px;">
    <p id="sec-fs-p">${synthR1Raw}</p>
  </fieldset>

  <dialog open id="api-secret-dlg" style="position: static; padding: 8px; margin: 12px 0; width: 420px;">
    <p id="sec-dlg-p">${synthR1Raw}</p>
  </dialog>

  <section id="plain-sec-attr" data-secret="${synthDataSec}" style="padding: 8px; border: 1px solid #cbd5e1; margin: 12px 0; width: 420px;">
    <p id="sec-attr-p">${synthR1Raw}</p>
  </section>

  <!-- Negative control: <form id="password-form"><button id="r2-ok-btn">Continue</button></form> -->
  <form id="password-form" style="padding: 8px; border: 1px solid #cbd5e1; margin: 12px 0; width: 420px;">
    <input id="r2-form-pwd" type="password" value="${synthPwd}" />
    <button id="r2-ok-btn" type="button">Continue</button>
  </form>

  <script>
    const ovOsh = document.getElementById('ov-osh-host').attachShadow({ mode: 'open' });
    ovOsh.appendChild(document.createTextNode('${synthR2Osh}'));

    const ancOsh = document.getElementById('anc-osh-host').attachShadow({ mode: 'open' });
    ancOsh.appendChild(document.createTextNode('${synthR2Osh}'));
    ancOsh.appendChild(document.createElement('slot'));
  </script>
</body>
</html>`);
        return;
      }

      if (parsed.pathname === '/grab-r2-closed-shadow') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Grab R2 Closed Shadow Fixture</title>
  <style>
    body { margin: 0; padding: 0; height: 2200px; font-family: "Courier New", monospace; }
    .target { width: 400px; height: 60px; padding: 8px; border: 1px solid #64748b; background: #f8fafc; box-sizing: border-box; }
  </style>
</head>
<body>
  <!-- Negative control 1: clean target far from all closed shadow boxes & their overflowing children -->
  <div id="far-clean-target" class="target" style="position:absolute; left:60px; top:20px;">Clean Far Target</div>

  <!-- Negative control 2: native user-agent shadow input must never be false-suppressed -->
  <input id="ua-text-input" type="text" value="Plain Native Input" style="position:absolute; left:60px; top:110px; width:260px; height:32px;" />

  <!-- 6a. Closed shadow host outside clip, closed child position:absolute overflowing into clip -->
  <div id="closed-escape-host" style="position:absolute; left:0; top:240px; width:10px; height:10px;"></div>
  <div id="closed-escape-target" class="target" style="position:absolute; left:60px; top:230px;">Safe Closed Escape Target</div>

  <!-- 6b. Nested closed-inside-closed shadow overflowing into clip -->
  <div id="nested-closed-outer" style="position:absolute; left:0; top:380px; width:10px; height:10px;"></div>
  <div id="nested-closed-target" class="target" style="position:absolute; left:60px; top:370px;">Safe Nested Closed Target</div>

  <!-- 6c. Scrolled closed shadow overflow (scrollY = 600) -->
  <div id="scrolled-closed-host" style="position:absolute; left:0; top:920px; width:10px; height:10px;"></div>
  <div id="scrolled-closed-target" class="target" style="position:absolute; left:60px; top:910px;">Safe Scrolled Closed Target</div>

  <!-- 6e. Closed shadow ::before pseudo-element escaping host box into clip -->
  <div id="pseudo-closed-host" style="position:absolute; left:0; top:1120px; width:10px; height:10px;"></div>
  <div id="pseudo-closed-target" class="target" style="position:absolute; left:60px; top:1110px;">Safe Pseudo Closed Target</div>

  <!-- 6d. Distant non-intersecting closed shadow host (with display:none child + select) -->
  <div id="distant-closed-host" style="position:absolute; left:60px; top:1600px; width:200px; height:40px;"></div>

  <script>
    const c1 = document.getElementById('closed-escape-host').attachShadow({ mode: 'closed' });
    c1.innerHTML = '<span style="position:absolute; left:100px; top:15px; white-space:nowrap;">${synthR2Closed}</span>';

    const cOuter = document.getElementById('nested-closed-outer').attachShadow({ mode: 'closed' });
    cOuter.innerHTML = '<div id="inner-closed-host" style="position:absolute; left:0; top:0; width:6px; height:6px;"></div>';
    const cInner = cOuter.getElementById('inner-closed-host').attachShadow({ mode: 'closed' });
    cInner.innerHTML = '<span style="position:absolute; left:110px; top:18px; white-space:nowrap;">${synthR2Nested}</span>';

    const cScroll = document.getElementById('scrolled-closed-host').attachShadow({ mode: 'closed' });
    cScroll.innerHTML = '<span style="position:absolute; left:100px; top:15px; white-space:nowrap;">${synthR2Closed}</span>';

    const cPseudo = document.getElementById('pseudo-closed-host').attachShadow({ mode: 'closed' });
    cPseudo.innerHTML = '<style>#cp::before { content: "${synthR2Closed}"; position: absolute; left: 100px; top: 15px; white-space: nowrap; }</style><div id="cp"></div>';

    const cDistant = document.getElementById('distant-closed-host').attachShadow({ mode: 'closed' });
    cDistant.innerHTML = '<span>Distant Closed Content</span><div style="display:none;">Hidden Inside Closed</div><select><option>Opt A</option></select>';
  </script>
</body>
</html>`);
        return;
      }

      if (parsed.pathname === '/grab-r3-regression') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Grab R3 Regression Fixture</title>
  <style>
    body { margin: 0; padding: 20px; font-family: "Courier New", monospace; }
    .lane { position: relative; width: 760px; height: 110px; margin: 18px 0; }
    .target { width: 320px; height: 56px; padding: 8px; border: 1px solid #64748b; background: #f8fafc; box-sizing: border-box; }
    #rt3-sec-attr::before { content: attr(data-secret); position: absolute; left: 24px; top: 18px; color: #111827; }
    #rt3-sec-aria::before { content: "${synthR3PseudoAttr}"; position: absolute; left: 24px; top: 18px; color: #111827; }
    #r3-pwd-form::before { content: "Login"; display: block; margin-bottom: 6px; color: #334155; }
    #padtop-host::before { content: "${synthR3PadTop}"; display: block; padding-top: 48px; white-space: nowrap; }
    #padleft-host::before { content: "${synthR3PadLeft}"; display: inline-block; padding-left: 440px; white-space: nowrap; }
    #borderleft-host::before { content: "${synthR3BorderLeft}"; display: inline-block; border-left: 440px solid transparent; white-space: nowrap; }
    #ov-marker-li::marker { content: "${synthR3Marker} "; }
    #sub-marker-li::marker { content: "${synthR3SubMarker} "; }
    .harmless-marker::marker { content: "• "; }
  </style>
</head>
<body>
  <!-- 1a. PR3B2-R3-01a (Bugbot #5113072986): benign intermediate ancestor text under sensitive <section> painting into <button> -->
  <section id="api-secret-rt2" style="padding: 12px; border: 1px solid #cbd5e1; width: 420px; margin: 16px 0;">
    <div id="rt2-benign-mid">${synthR3Rt2Raw}<button id="rt2-btn" type="button" style="display:block; margin-top:-20px; width:160px; height:32px;">Copy</button></div>
  </section>

  <!-- 1b. PR3B2-R3-01b (Bugbot #5113072992): <section data-secret> & <section aria-label="API Secret"> ::before overlapping <button> -->
  <section id="rt3-sec-attr" data-secret="${synthR3PseudoAttr}" style="position:relative; padding: 12px; border: 1px solid #cbd5e1; width: 420px; height: 70px; margin: 16px 0;">
    <button id="rt3-btn-attr" type="button" style="position:absolute; left:20px; top:14px; width:260px; height:34px;">Copy Secret</button>
  </section>

  <section id="rt3-sec-aria" aria-label="API Secret" style="position:relative; padding: 12px; border: 1px solid #cbd5e1; width: 420px; height: 70px; margin: 16px 0;">
    <button id="rt3-btn-aria" type="button" style="position:absolute; left:20px; top:14px; width:260px; height:34px;">Copy Labelled</button>
  </section>

  <!-- 3. Critical negative control: <form id="password-form"> with harmless ::before { content: "Login" } and <button id="r3-ok-btn"> -->
  <form id="r3-pwd-form" name="password-form" aria-label="Password Form" style="padding: 12px; border: 1px solid #cbd5e1; width: 420px; margin: 16px 0;">
    <input id="r3-form-pwd" type="password" value="${synthPwd}" />
    <button id="r3-ok-btn" type="button">Continue</button>
  </form>

  <!-- 4. PR3B2-R3-02 (Bugbot #5113072996): ::before pushed into clip via padding-top, padding-left, and border-left -->
  <div class="lane">
    <div id="padtop-host" style="position:absolute; left:20px; top:0; width:10px; height:10px; overflow:visible;"></div>
    <div id="padtop-tgt" class="target" style="position:absolute; left:20px; top:40px;">Safe PadTop Target</div>
  </div>

  <div class="lane">
    <div id="padleft-host" style="position:absolute; left:0; top:18px; width:10px; height:20px; overflow:visible;"></div>
    <div id="padleft-tgt" class="target" style="position:absolute; left:430px; top:10px;">Safe PadLeft Target</div>
  </div>

  <div class="lane">
    <div id="borderleft-host" style="position:absolute; left:0; top:18px; width:10px; height:20px; overflow:visible;"></div>
    <div id="borderleft-tgt" class="target" style="position:absolute; left:430px; top:10px;">Safe BorderLeft Target</div>
  </div>

  <!-- 5a. PR3B2-R3-G01: non-descendant overlapping li::marker secret (outside marker paints left into target clip) -->
  <div class="lane">
    <div id="marker-target" class="target" style="position:absolute; left:20px; top:10px;">Safe Marker Target</div>
    <ul style="position:absolute; left:360px; top:16px; margin:0; padding:0;">
      <li id="ov-marker-li">Adjacent Item</li>
    </ul>
  </div>

  <!-- 5b. PR3B2-R3-G01: subtree descendant li::marker secret -->
  <div id="sub-marker-card" class="target" style="height: 80px; padding-left: 240px; width: 520px; margin: 16px 0;">
    <ul style="margin:0; padding:0;">
      <li id="sub-marker-li">Subtree Marker Item</li>
    </ul>
  </div>

  <!-- 5c. Negative controls: normal <ul><li>Safe</li></ul> and custom harmless ::marker { content: "• " } -->
  <div id="normal-ul-card" class="target" style="height: 80px; margin: 16px 0;">
    <ul style="margin: 0; padding-left: 24px;">
      <li id="normal-li">Safe Normal Item</li>
    </ul>
  </div>

  <div id="harmless-marker-card" class="target" style="height: 80px; margin: 16px 0;">
    <ul style="margin: 0; padding-left: 24px;">
      <li id="harmless-marker-li" class="harmless-marker">Safe Custom Marker Item</li>
    </ul>
  </div>
</body>
</html>`);
        return;
      }

      if (parsed.pathname === '/grab-r4-regression') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Grab R4 Regression Fixture</title>
  <style>
    body { margin: 0; padding: 20px; font-family: "Courier New", monospace; }
    .lane { position: relative; width: 760px; height: 120px; margin: 18px 0; }
    .target { width: 320px; height: 56px; padding: 8px; border: 1px solid #64748b; background: #f8fafc; box-sizing: border-box; }
    #d1-wrap::after { content: "${synthR4Aftb}"; }
    #api-secret-d1b::after { content: "${synthR4AftbRaw}"; position: relative; top: -26px; }
    #d3-wrap::before { content: "\\A\\A\\A\\A${synthR4Pren}"; white-space: pre; }
    #d5-host::before { content: "${synthR4NegInd}"; display: block; text-indent: -400px; white-space: nowrap; }
    #d6-host::before { content: "\\A\\A\\A\\A${synthR4SibNew}"; white-space: pre; }
    #api-secret-nonov::before { content: "★"; display: block; }
  </style>
</head>
<body>
  <!-- Negative control: non-overlapping decorative ::before at top of sensitive <section> must NOT suppress bottom <button> -->
  <section id="api-secret-nonov" style="padding: 12px; border: 1px solid #cbd5e1; width: 420px; margin: 16px 0;">
    <div style="height: 60px;"></div>
    <button id="r4-sec-nonov-btn" type="button" style="display:block; width:160px; height:32px;">Safe Copy</button>
  </section>

  <!-- D1: ancestor default inline ::after after block child with negative margin-bottom -->
  <div id="d1-wrap" style="padding: 12px; border: 1px solid #cbd5e1; width: 420px; margin: 16px 0;">
    <button id="d1-btn" type="button" style="display:block; width:240px; height:32px; margin-bottom:-28px;">Copy</button>
  </div>

  <!-- D1b: sensitive <section> default inline ::after after block child shifted up with position:relative; top:-26px -->
  <section id="api-secret-d1b" style="padding: 12px; border: 1px solid #cbd5e1; width: 420px; margin: 16px 0;">
    <button id="d1b-btn" type="button" style="display:block; width:240px; height:32px;">Copy</button>
  </section>

  <!-- D3: ancestor ::before with white-space:pre explicit \A newlines covering target -->
  <div id="d3-wrap" style="padding: 12px; border: 1px solid #cbd5e1; width: 420px; margin: 16px 0;">
    <button id="d3-btn" type="button" style="display:block; margin-top:-20px; width:240px; height:32px;">Copy</button>
  </div>

  <!-- D5: right sibling ::before with negative text-indent:-400px painting left into target -->
  <div class="lane">
    <div id="d5-tgt" class="target" style="position:absolute; left:20px; top:10px;">Safe NegIndent Target</div>
    <div id="d5-host" style="position:absolute; left:430px; top:20px; width:20px; height:20px; overflow:visible;"></div>
  </div>

  <!-- D6: top sibling ::before with white-space:pre explicit \A newlines painting down into target -->
  <div class="lane">
    <div id="d6-host" style="position:absolute; left:20px; top:0; width:10px; height:10px; overflow:visible;"></div>
    <div id="d6-tgt" class="target" style="position:absolute; left:20px; top:65px;">Safe SibPre Target</div>
  </div>
</body>
</html>`);
        return;
      }

      if (parsed.pathname === '/grab-r4-sticky') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Grab R4 Sticky Fixture</title>
  <style>
    body { margin: 0; padding: 0; font-family: "Courier New", monospace; }
    #d2-wrap { position: relative; height: 1800px; }
    #d2-wrap::before { content: "${synthR4Sticky}"; display: block; position: sticky; top: 0; background: #fff; }
  </style>
</head>
<body>
  <div id="d2-wrap">
    <button id="d2-btn" type="button" style="position:absolute; left:20px; top:400px; width:260px; height:36px;">Sticky Covered Button</button>
  </div>
</body>
</html>`);
        return;
      }

      if (parsed.pathname === '/captcha') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
<head><title>Security Check</title></head>
<body>
  <div class="cf-turnstile" data-sitekey="demo">请完成安全验证</div>
  <div id="visible-otp-echo">您的验证码为 ${synthCaptchaOtp}</div>
  <input id="cap-pwd" type="password" value="${synthPwd}" />
</body>
</html>`);
        return;
      }

      if (parsed.pathname === '/rebind-page') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><button id="rebind-btn">Rebind Target</button></body></html>');
        return;
      }

      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><p>ok</p></body></html>');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind HTTP server');
    port = addr.port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('NEG-G1: redacts filled & empty password inputs across selector, point, and focused modes with zero PNG and zero plaintext', async () => {
    const events = new BrowserOpsEventEmitter();
    const capturedEvents: BrowserOpsDrawerEvent[] = [];
    const engine = new BrowserOpsEngine(
      { artifactDir: path.join(tmpDir, 'neg-g1'), headless: true },
      events,
    );
    const executeTool = createBrowserOpsToolExecutor(engine);
    const sessionId = 'sess-neg-g1';
    const unsub = events.onSession(sessionId, (e) => capturedEvents.push(e));

    try {
      const openRes = await engine.openUrl({ sessionId, url: `${baseUrl}/grab-suite` });
      expect(openRes.ok).toBe(true);

      const fillRes = await engine.fill({ sessionId, selector: '#pwd-field', value: synthPwd });
      expect(fillRes.ok && fillRes.redacted).toBe(true);

      const pngsBefore = listPngFiles(path.join(tmpDir, 'neg-g1')).length;

      // Mode 1: selector (filled password)
      const bySel = await executeTool('browser_grab_element', {
        sessionId,
        selector: '#pwd-field',
      });
      expect(bySel.ok).toBe(true);
      if (!bySel.ok || bySel.action !== 'grabElement') throw new Error('bySel failed');
      expect(bySel.mode).toBe('selector');
      expect(bySel.element.isSensitive).toBe(true);
      expect(bySel.element.redacted).toBe(true);
      expect(bySel.element.value).toBe(REDACTED_VALUE);
      expect(bySel.element.text).toBe(REDACTED_VALUE);
      expect(bySel.element.aria.valueText).toBe(REDACTED_VALUE);
      expect(bySel.element.selector).not.toContain('pwd-field');
      expect(bySel.element.selector).not.toContain('password');
      expect(bySel.screenshot).toBeNull();
      expect(bySel.screenshotSuppressedReason).toBe('SENSITIVE_ELEMENT_REDACTED');

      // Empty password input MUST still return value: '[REDACTED]' (never reveal empty vs non-empty)
      const emptyPwd = await engine.grabElement({ sessionId, selector: '#empty-pwd' });
      expect(emptyPwd.ok).toBe(true);
      if (!emptyPwd.ok) throw new Error('emptyPwd failed');
      expect(emptyPwd.element.isSensitive).toBe(true);
      expect(emptyPwd.element.value).toBe(REDACTED_VALUE);
      expect(emptyPwd.screenshot).toBeNull();
      expect(emptyPwd.screenshotSuppressedReason).toBe('SENSITIVE_ELEMENT_REDACTED');

      // Mode 2: viewport CSS point hit-testing #pwd-field
      const box = bySel.element.boundingBox;
      expect(box).not.toBeNull();
      const byPoint = await engine.grabElement({
        sessionId,
        point: { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 },
      });
      expect(byPoint.ok).toBe(true);
      if (!byPoint.ok) throw new Error('byPoint failed');
      expect(byPoint.mode).toBe('point');
      expect(byPoint.element.isSensitive).toBe(true);
      expect(byPoint.element.redacted).toBe(true);
      expect(byPoint.element.value).toBe(REDACTED_VALUE);
      expect(byPoint.screenshot).toBeNull();
      expect(byPoint.screenshotSuppressedReason).toBe('SENSITIVE_ELEMENT_REDACTED');

      // Mode 3: focused=true after clicking/focusing #pwd-field
      await engine.click({ sessionId, selector: '#pwd-field' });
      const byFocused = await engine.grabElement({ sessionId, focused: true });
      expect(byFocused.ok).toBe(true);
      if (!byFocused.ok) throw new Error('byFocused failed');
      expect(byFocused.mode).toBe('focused');
      expect(byFocused.element.isSensitive).toBe(true);
      expect(byFocused.element.redacted).toBe(true);
      expect(byFocused.element.value).toBe(REDACTED_VALUE);
      expect(byFocused.screenshot).toBeNull();
      expect(byFocused.screenshotSuppressedReason).toBe('SENSITIVE_ELEMENT_REDACTED');

      // Zero PNGs written and zero screenshot_captured events
      expect(listPngFiles(path.join(tmpDir, 'neg-g1')).length).toBe(pngsBefore);
      expect(capturedEvents.filter((e) => e.type === 'screenshot_captured')).toHaveLength(0);

      const preview = await engine.previewState({ sessionId });
      const serialized = JSON.stringify({ bySel, emptyPwd, byPoint, byFocused, preview, capturedEvents });
      expect(serialized).not.toContain(synthPwd);
      expect(serialized).not.toContain('pwd-val-hidden');
    } finally {
      unsub();
      await engine.closeAllSessions({ purgeArtifacts: true });
    }
  });

  it('NEG-G2: enforces 6+1 plane redaction across sensitive attributes, OTP, page/href/style/srcset URLs, parent containers (span/pwd/shadow/iframe/canvas/live-.value/split-text), OTP echo, and sensitive input selector', async () => {
    const events = new BrowserOpsEventEmitter();
    const capturedEvents: BrowserOpsDrawerEvent[] = [];
    const artDir = path.join(tmpDir, 'neg-g2');
    const engine = new BrowserOpsEngine({ artifactDir: artDir, headless: true }, events);
    const sessionId = 'sess-neg-g2';
    const unsub = events.onSession(sessionId, (e) => capturedEvents.push(e));

    try {
      // Open fixture WITH sensitive JWT in active page URL (Plane 7 sink!)
      const openRes = await engine.openUrl({
        sessionId,
        url: `${baseUrl}/grab-suite?access_token=${synthJwt}&view=1`,
      });
      expect(openRes.ok).toBe(true);

      // Establish baseline latestScreenshot so we verify element_crop NEVER overwrites it
      const baselineShot = await engine.screenshotViewport({ sessionId, label: 'baseline' });
      expect(baselineShot.ok).toBe(true);
      if (!baselineShot.ok) throw new Error('baselineShot failed');
      const baselineSha = baselineShot.screenshot.sha256;

      // Fill OTP -> triggers echo into ordinary <span id="otp-echo"> and adds synthOtp to knownSensitiveValues
      const fillOtp = await engine.fill({ sessionId, selector: '#otp-input', value: synthOtp });
      expect(fillOtp.ok && fillOtp.redacted).toBe(true);

      // 1. data-token / data-secret / data-cookie
      const attrRes = await engine.grabElement({ sessionId, selector: '#attr-token-el' });
      expect(attrRes.ok).toBe(true);
      if (!attrRes.ok) throw new Error('attrRes failed');
      expect(attrRes.url).toBe(`${baseUrl}/grab-suite?access_token=${REDACTED_VALUE}&view=1`);
      expect(attrRes.element.isSensitive).toBe(true);
      expect(attrRes.element.attributes['data-token']).toBe(REDACTED_VALUE);
      expect(attrRes.element.attributes['data-secret']).toBe(REDACTED_VALUE);
      expect(attrRes.element.attributes['data-cookie']).toBe(REDACTED_VALUE);
      expect(attrRes.screenshot).toBeNull();
      expect(attrRes.screenshotSuppressedReason).toBe('SENSITIVE_ELEMENT_REDACTED');

      // 2. OTP autocomplete="one-time-code"
      const otpRes = await engine.grabElement({ sessionId, selector: '#otp-input' });
      expect(otpRes.ok).toBe(true);
      if (!otpRes.ok) throw new Error('otpRes failed');
      expect(otpRes.element.isSensitive).toBe(true);
      expect(otpRes.element.value).toBe(REDACTED_VALUE);
      expect(otpRes.screenshot).toBeNull();
      expect(otpRes.screenshotSuppressedReason).toBe('SENSITIVE_ELEMENT_REDACTED');

      // 3. href / style / srcset URL redaction on non-sensitive <a>
      const linkRes = await engine.grabElement({ sessionId, selector: '#auth-link' });
      expect(linkRes.ok).toBe(true);
      if (!linkRes.ok) throw new Error('linkRes failed');
      expect(linkRes.element.redacted).toBe(true);
      expect(linkRes.element.attributes.href).toBe(
        `https://portal.opcorbit.test/cb?access_token=${REDACTED_VALUE}&tab=1`,
      );
      expect(linkRes.element.attributes.style).toContain(`token=${REDACTED_VALUE}`);
      expect(linkRes.element.attributes.srcset).toContain(`api_key=${REDACTED_VALUE}`);

      // 4. Parent container with <span id="api-secret">custom-erp-raw-secret-999</span>
      const secretChildCard = await engine.grabElement({ sessionId, selector: '#card-order-box' });
      expect(secretChildCard.ok).toBe(true);
      if (!secretChildCard.ok) throw new Error('secretChildCard failed');
      expect(secretChildCard.element.isSensitive).toBe(false);
      expect(secretChildCard.element.redacted).toBe(true);
      expect(secretChildCard.element.text).toContain('Order Header');
      expect(secretChildCard.element.text).toContain(REDACTED_VALUE);
      expect(secretChildCard.element.text).not.toContain(synthRawSpanSecret);
      expect(secretChildCard.screenshot).not.toBeNull();
      expect(secretChildCard.screenshot?.kind).toBe('element_crop');

      // 5. Parent container with <input type="password"> -> masked element_crop PNG, latestScreenshot UNCHANGED
      // Blur before both captures so Linux Chromium Aura outer focus ring never differs across fills;
      // doubling the password length (22 -> 44 chars) MUST produce the EXACT same PNG SHA-256!
      const g2Page = (
        engine as unknown as { sessions: Map<string, { page: import('playwright').Page }> }
      ).sessions.get(sessionId)!.page;
      await engine.fill({ sessionId, selector: '#card-pwd', value: synthPwd });
      await g2Page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

      const pwdCard = await engine.grabElement({ sessionId, selector: '#card-login-panel' });
      expect(pwdCard.ok).toBe(true);
      if (!pwdCard.ok) throw new Error('pwdCard failed');
      expect(pwdCard.element.isSensitive).toBe(false);
      expect(pwdCard.element.redacted).toBe(true);
      expect(pwdCard.screenshot).not.toBeNull();
      expect(pwdCard.screenshot?.kind).toBe('element_crop');
      expect(pwdCard.screenshot?.url).toBe(`${baseUrl}/grab-suite?access_token=${REDACTED_VALUE}&view=1`);
      const pwdCropBuf = fs.readFileSync(pwdCard.screenshot!.path);
      expect(pwdCropBuf.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
      expect(crypto.createHash('sha256').update(pwdCropBuf).digest('hex')).toBe(
        pwdCard.screenshot!.sha256,
      );

      await engine.fill({ sessionId, selector: '#card-pwd', value: `${synthPwd}${synthPwd}` });
      await g2Page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      const pwdCardAfterMut = await engine.grabElement({ sessionId, selector: '#card-login-panel' });
      expect(pwdCardAfterMut.ok).toBe(true);
      if (!pwdCardAfterMut.ok) throw new Error('pwdCardAfterMut failed');
      expect(pwdCardAfterMut.screenshot?.sha256).toBe(pwdCard.screenshot!.sha256);

      // 6. Parent container with open shadowRoot password input + shadow secret span (lock masked PNG SHA invariance)
      const shadowPwdCard = await engine.grabElement({ sessionId, selector: '#card-shadow-panel' });
      expect(shadowPwdCard.ok).toBe(true);
      if (!shadowPwdCard.ok) throw new Error('shadowPwdCard failed');
      expect(shadowPwdCard.element.isSensitive).toBe(false);
      expect(shadowPwdCard.element.redacted).toBe(true);
      expect(shadowPwdCard.element.text).toContain('Shadow Container');
      expect(shadowPwdCard.element.text).toContain(REDACTED_VALUE);
      expect(shadowPwdCard.element.text).not.toContain(synthShadowSecret);
      expect(shadowPwdCard.screenshot).not.toBeNull();
      await g2Page.evaluate((nextVal) => {
        const sr = document.getElementById('shadow-host')?.shadowRoot;
        const inp = sr?.getElementById('sh-pwd') as HTMLInputElement | null;
        if (inp) inp.value = nextVal;
      }, `${synthShadowSecretAlt}${synthShadowSecretAlt}`);
      const shadowPwdCardAfterMut = await engine.grabElement({
        sessionId,
        selector: '#card-shadow-panel',
      });
      expect(shadowPwdCardAfterMut.ok).toBe(true);
      if (!shadowPwdCardAfterMut.ok) throw new Error('shadowPwdCardAfterMut failed');
      expect(shadowPwdCardAfterMut.screenshot?.sha256).toBe(shadowPwdCard.screenshot!.sha256);

      // 7. Parent container with harmless <iframe> and <canvas> -> Fail-Closed SENSITIVE_DESCENDANT_UNMASKABLE & redacted === false (Bugbot #5112779458)
      const iframeCard = await engine.grabElement({ sessionId, selector: '#card-iframe' });
      expect(iframeCard.ok).toBe(true);
      if (!iframeCard.ok) throw new Error('iframeCard failed');
      expect(iframeCard.screenshot).toBeNull();
      expect(iframeCard.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');
      expect(iframeCard.element.redacted).toBe(false);

      const canvasCard = await engine.grabElement({ sessionId, selector: '#card-canvas' });
      expect(canvasCard.ok).toBe(true);
      if (!canvasCard.ok) throw new Error('canvasCard failed');
      expect(canvasCard.screenshot).toBeNull();
      expect(canvasCard.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');
      expect(canvasCard.element.redacted).toBe(false);

      // 8. Parent container with plain <input> whose live .value contains sk-live-... secret (lock masked PNG SHA invariance)
      const liveValCard = await engine.grabElement({ sessionId, selector: '#card-live-val' });
      expect(liveValCard.ok).toBe(true);
      if (!liveValCard.ok) throw new Error('liveValCard failed');
      expect(liveValCard.element.isSensitive).toBe(false);
      expect(liveValCard.element.redacted).toBe(true);
      expect(liveValCard.element.text).not.toContain(synthSkLive);
      expect(liveValCard.screenshot).not.toBeNull();
      await g2Page.evaluate((nextVal) => {
        const el = document.getElementById('plain-live-input') as HTMLInputElement | null;
        if (el) el.value = nextVal;
      }, synthSkLiveAlt);
      const liveValCardAfterMut = await engine.grabElement({
        sessionId,
        selector: '#card-live-val',
      });
      expect(liveValCardAfterMut.ok).toBe(true);
      if (!liveValCardAfterMut.ok) throw new Error('liveValCardAfterMut failed');
      expect(liveValCardAfterMut.screenshot?.sha256).toBe(liveValCard.screenshot!.sha256);

      // 8b. Pattern-only non-sensitive id <span id="plain-note">sk-live-...</span> (PR3B2-G07)
      const patternOnlyCard = await engine.grabElement({
        sessionId,
        selector: '#card-pattern-only',
      });
      expect(patternOnlyCard.ok).toBe(true);
      if (!patternOnlyCard.ok) throw new Error('patternOnlyCard failed');
      expect(patternOnlyCard.element.isSensitive).toBe(false);
      expect(patternOnlyCard.element.redacted).toBe(true);
      expect(patternOnlyCard.element.text).toBe(`Plain Panel ${REDACTED_VALUE}`);
      expect(patternOnlyCard.element.text).not.toContain(synthSkLive);

      // 9. Split secret across adjacent sibling <span>s -> redacted (zero tail leak!) & fail-closed screenshot
      const splitCard = await engine.grabElement({ sessionId, selector: '#card-split-panel' });
      expect(splitCard.ok).toBe(true);
      if (!splitCard.ok) throw new Error('splitCard failed');
      expect(splitCard.element.isSensitive).toBe(false);
      expect(splitCard.element.redacted).toBe(true);
      expect(splitCard.element.text).not.toContain(synthSkLive);
      expect(splitCard.element.text).not.toContain(synthSkLive.slice(10));
      expect(splitCard.screenshot).toBeNull();
      expect(splitCard.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      // 10. Echoed OTP inside ordinary <span id="otp-echo"> & parent #echo-wrapper + uppercase contenteditable="TRUE" + aria-labelledby pointing to #api-secret
      const echoSpan = await engine.grabElement({ sessionId, selector: '#otp-echo' });
      expect(echoSpan.ok).toBe(true);
      if (!echoSpan.ok) throw new Error('echoSpan failed');
      expect(echoSpan.element.isSensitive).toBe(true);
      expect(echoSpan.element.text).toBe(REDACTED_VALUE);
      expect(echoSpan.screenshot).toBeNull();
      expect(echoSpan.screenshotSuppressedReason).toBe('SENSITIVE_ELEMENT_REDACTED');

      const ceUpper = await engine.grabElement({ sessionId, selector: '#ce-upper' });
      expect(ceUpper.ok).toBe(true);
      if (!ceUpper.ok) throw new Error('ceUpper failed');
      expect(ceUpper.element.isSensitive).toBe(true);
      expect(ceUpper.element.value).toBe(REDACTED_VALUE);
      expect(ceUpper.element.text).toBe(REDACTED_VALUE);
      expect(ceUpper.screenshot).toBeNull();
      expect(ceUpper.screenshotSuppressedReason).toBe('SENSITIVE_ELEMENT_REDACTED');

      const labelledSecret = await engine.grabElement({
        sessionId,
        selector: '#card-labelled-panel',
      });
      expect(labelledSecret.ok).toBe(true);
      if (!labelledSecret.ok) throw new Error('labelledSecret failed');
      expect(labelledSecret.element.aria.labelledBy).toBe(REDACTED_VALUE);
      expect(labelledSecret.element.aria.accessibleName).not.toContain(synthRawSpanSecret);

      // 11. Sensitive input selector (data-token="...") -> scrubbed across result, trace, and events
      const selSecretGrab = await engine.grabElement({
        sessionId,
        selector: `button[data-token="${synthSelSecret}"]`,
      });
      expect(selSecretGrab.ok).toBe(true);
      if (!selSecretGrab.ok) throw new Error('selSecretGrab failed');
      expect(selSecretGrab.element.isSensitive).toBe(true);
      expect(selSecretGrab.element.selector).not.toContain(synthSelSecret);
      expect(selSecretGrab.element.attributes['data-token']).toBe(REDACTED_VALUE);

      // Confirm latestScreenshot was NOT overwritten by any element_crop
      const preview = await engine.previewState({ sessionId });
      expect(preview.ok).toBe(true);
      if (!preview.ok) throw new Error('preview failed');
      expect(preview.latestScreenshot?.sha256).toBe(baselineSha);
      expect(preview.url).toBe(`${baseUrl}/grab-suite?access_token=${REDACTED_VALUE}&view=1`);

      const fullAuditBlob = JSON.stringify({
        attrRes,
        otpRes,
        linkRes,
        secretChildCard,
        pwdCard,
        shadowPwdCard,
        iframeCard,
        canvasCard,
        liveValCard,
        splitCard,
        echoSpan,
        ceUpper,
        labelledSecret,
        selSecretGrab,
        preview,
        capturedEvents,
      });

      for (const secret of [
        synthJwt,
        synthSkLive,
        synthPwd,
        synthDataTok,
        synthDataSec,
        synthDataCk,
        synthRawSpanSecret,
        synthShadowSecret,
        synthSelSecret,
        synthOtp,
        'Z9Q',
      ]) {
        expect(fullAuditBlob, `NEG-G2 must never leak ${secret}`).not.toContain(secret);
      }
    } finally {
      unsub();
      await engine.closeAllSessions({ purgeArtifacts: true });
    }
  });

  it('NEG-G3: grabs non-sensitive elements via 3 modes with real PNG crops, below-fold & scrolled-above zero-scroll crops, shadow round-trip, DISABLED_BY_CALLER, ELEMENT_NOT_VISIBLE, and ELEMENT_OUT_OF_VIEWPORT', async () => {
    const artDir = path.join(tmpDir, 'neg-g3');
    const engine = new BrowserOpsEngine({ artifactDir: artDir, headless: true });
    const sessionId = 'sess-neg-g3';

    try {
      await engine.openUrl({ sessionId, url: `${baseUrl}/grab-suite` });
      const baseline = await engine.screenshotViewport({ sessionId, label: 'vp-base' });
      expect(baseline.ok).toBe(true);
      if (!baseline.ok) throw new Error('baseline failed');
      const baselineSha = baseline.screenshot.sha256;

      // 1. Selector mode on non-sensitive button (with inline dataUri)
      const btnGrab = await engine.grabElement({
        sessionId,
        selector: '#save-action-btn',
        includeInlineDataUri: true,
      });
      expect(btnGrab.ok).toBe(true);
      if (!btnGrab.ok) throw new Error('btnGrab failed');
      expect(btnGrab.mode).toBe('selector');
      expect(btnGrab.element.selector).toBe('#save-action-btn');
      expect(btnGrab.element.alternativeSelectors).toContain('[data-testid="save-action"]');
      expect(btnGrab.element.matchedCount).toBe(1);
      expect(btnGrab.element.isSensitive).toBe(false);
      expect(btnGrab.element.redacted).toBe(false);
      expect(btnGrab.element.aria.role).toBe('button');
      expect(btnGrab.element.aria.accessibleName).toBe('Save Order');
      expect(btnGrab.element.aria.describedBy).toBe('Saves draft order safely');
      expect(btnGrab.element.boundingBox).not.toBeNull();
      expect(btnGrab.screenshot).not.toBeNull();
      expect(btnGrab.screenshot?.kind).toBe('element_crop');
      expect(btnGrab.screenshot?.inlinePreview.dataUri).toMatch(/^data:image\/png;base64,/);
      const btnPng = fs.readFileSync(btnGrab.screenshot!.path);
      expect(btnPng.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
      expect(crypto.createHash('sha256').update(btnPng).digest('hex')).toBe(
        btnGrab.screenshot!.sha256,
      );

      // Multi-match selector returns matchedCount > 1 and picks first element
      const dupGrab = await engine.grabElement({
        sessionId,
        selector: '.dup-item',
        includeScreenshot: false,
      });
      expect(dupGrab.ok).toBe(true);
      if (!dupGrab.ok) throw new Error('dupGrab failed');
      expect(dupGrab.element.matchedCount).toBe(2);
      expect(dupGrab.element.selector).toBe('#dup-1');
      expect(dupGrab.screenshot).toBeNull();
      expect(dupGrab.screenshotSuppressedReason).toBe('DISABLED_BY_CALLER');

      // 2. Point mode & focused mode on non-sensitive button
      const box = btnGrab.element.boundingBox!;
      const ptGrab = await engine.grabElement({
        sessionId,
        point: { x: box.x + box.width / 2, y: box.y + box.height / 2 },
      });
      expect(ptGrab.ok).toBe(true);
      if (!ptGrab.ok) throw new Error('ptGrab failed');
      expect(ptGrab.mode).toBe('point');
      expect(ptGrab.element.selector).toBe('#save-action-btn');
      expect(ptGrab.screenshot?.kind).toBe('element_crop');

      await engine.click({ sessionId, selector: '#save-action-btn' });
      const focGrab = await engine.grabElement({ sessionId, focused: true });
      expect(focGrab.ok).toBe(true);
      if (!focGrab.ok) throw new Error('focGrab failed');
      expect(focGrab.mode).toBe('focused');
      expect(focGrab.element.selector).toBe('#save-action-btn');

      // Open shadowRoot round-trip selector (host >> inner) + shadow-piercing point & focused modes
      const shGrab = await engine.grabElement({
        sessionId,
        selector: '#safe-shadow-host >> #safe-sh-btn',
      });
      expect(shGrab.ok).toBe(true);
      if (!shGrab.ok) throw new Error('shGrab failed');
      expect(shGrab.element.selector).toBe('#safe-shadow-host >> #safe-sh-btn');
      expect(shGrab.element.text).toBe('Shadow Confirm');

      const shBox = shGrab.element.boundingBox!;
      const shByPoint = await engine.grabElement({
        sessionId,
        point: { x: shBox.x + shBox.width / 2, y: shBox.y + shBox.height / 2 },
        includeScreenshot: false,
      });
      expect(shByPoint.ok).toBe(true);
      if (!shByPoint.ok) throw new Error('shByPoint failed');
      expect(shByPoint.element.selector).toBe('#safe-shadow-host >> #safe-sh-btn');

      await engine.click({ sessionId, selector: '#safe-shadow-host >> #safe-sh-btn' });
      const shByFocus = await engine.grabElement({
        sessionId,
        focused: true,
        includeScreenshot: false,
      });
      expect(shByFocus.ok).toBe(true);
      if (!shByFocus.ok) throw new Error('shByFocus failed');
      expect(shByFocus.element.selector).toBe('#safe-shadow-host >> #safe-sh-btn');

      // 3. Below-fold element (y = 1200, scrollY = 0) -> valid PNG & scrollY === 0
      const page = (
        engine as unknown as { sessions: Map<string, { page: import('playwright').Page }> }
      ).sessions.get(sessionId)!.page;
      const scrollBeforeBelow = await page.evaluate(() => window.scrollY);
      expect(scrollBeforeBelow).toBe(0);

      const belowGrab = await engine.grabElement({ sessionId, selector: '#below-fold-card' });
      expect(belowGrab.ok).toBe(true);
      if (!belowGrab.ok) throw new Error('belowGrab failed');
      expect(belowGrab.screenshot).not.toBeNull();
      expect(fs.readFileSync(belowGrab.screenshot!.path).subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);

      // 4. Scrolled-above element (scrollY = 600, rect.top < 0) -> valid PNG & scrollY === 600 (zero scroll mutation)
      await page.evaluate(() => window.scrollTo(0, 600));
      const scrollBeforeAbove = await page.evaluate(() => window.scrollY);
      expect(scrollBeforeAbove).toBe(600);

      const aboveGrab = await engine.grabElement({ sessionId, selector: '#above-fold-card' });
      expect(aboveGrab.ok).toBe(true);
      if (!aboveGrab.ok) throw new Error('aboveGrab failed');
      expect(aboveGrab.element.boundingBox!.y).toBeLessThan(0);
      expect(aboveGrab.screenshot).not.toBeNull();
      expect(fs.readFileSync(aboveGrab.screenshot!.path).subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
      expect(await page.evaluate(() => window.scrollY)).toBe(600);

      // 5. display:none element -> ELEMENT_NOT_VISIBLE; negative offscreen -> ELEMENT_OUT_OF_VIEWPORT
      const hiddenGrab = await engine.grabElement({ sessionId, selector: '#hidden-box' });
      expect(hiddenGrab.ok).toBe(true);
      if (!hiddenGrab.ok) throw new Error('hiddenGrab failed');
      expect(hiddenGrab.element.visible).toBe(false);
      expect(hiddenGrab.screenshot).toBeNull();
      expect(hiddenGrab.screenshotSuppressedReason).toBe('ELEMENT_NOT_VISIBLE');

      const offscreenGrab = await engine.grabElement({ sessionId, selector: '#offscreen-neg' });
      expect(offscreenGrab.ok).toBe(true);
      if (!offscreenGrab.ok) throw new Error('offscreenGrab failed');
      expect(offscreenGrab.screenshot).toBeNull();
      expect(offscreenGrab.screenshotSuppressedReason).toBe('ELEMENT_OUT_OF_VIEWPORT');

      // 6. latestScreenshot MUST remain untouched across all element crops
      const preview = await engine.previewState({ sessionId });
      expect(preview.ok && preview.latestScreenshot?.sha256 === baselineSha).toBe(true);
    } finally {
      await engine.closeAllSessions({ purgeArtifacts: true });
    }
  });

  it('NEG-G4: enforces CAPTCHA zero-PNG pause, post-load DNS rebinding block, structured INVALID_SELECTOR & ELEMENT_NOT_FOUND, and persistent profile openWithProfile + grabElement integration', async () => {
    const events = new BrowserOpsEventEmitter();
    const capturedEvents: BrowserOpsDrawerEvent[] = [];
    const artDir = path.join(tmpDir, 'neg-g4-art');
    const profileDir = path.join(tmpDir, 'neg-g4-profiles');
    let rebindActive = false;

    const engine = new BrowserOpsEngine(
      {
        artifactDir: artDir,
        profileRootDir: profileDir,
        headless: true,
        launchArgs: ['--host-resolver-rules=MAP rebind.opcorbit.test 127.0.0.1'],
        policy: {
          allowLocalhost: true,
          allowedDomains: ['rebind.opcorbit.test'],
          dnsLookup: async (hostname) => {
            if (hostname === 'rebind.opcorbit.test') {
              return rebindActive
                ? [{ address: '169.254.169.254', family: 4 }]
                : [{ address: '93.184.216.34', family: 4 }];
            }
            return [{ address: '127.0.0.1', family: 4 }];
          },
        },
      },
      events,
    );

    const sessionId = 'sess-neg-g4';
    const unsub = events.onSession(sessionId, (e) => capturedEvents.push(e));

    try {
      // 1. Open safe page & capture baseline screenshot
      await engine.openUrl({ sessionId, url: `${baseUrl}/grab-suite` });
      const baseShot = await engine.screenshotViewport({ sessionId, label: 'before-captcha' });
      expect(baseShot.ok).toBe(true);
      if (!baseShot.ok) throw new Error('baseShot failed');
      const baseSha = baseShot.screenshot.sha256;

      // Invalid CSS selector -> structured INVALID_SELECTOR (never throws)
      const invalidSel = await engine.grabElement({ sessionId, selector: 'div[[[' });
      expect(invalidSel.ok).toBe(false);
      if (invalidSel.ok || invalidSel.code !== 'INVALID_SELECTOR') {
        throw new Error(`Expected INVALID_SELECTOR, got ${JSON.stringify(invalidSel)}`);
      }

      // Out-of-bounds point & unfocused document -> structured ELEMENT_NOT_FOUND
      const missedPoint = await engine.grabElement({
        sessionId,
        point: { x: 99999, y: 99999 },
      });
      expect(missedPoint.ok).toBe(false);
      if (missedPoint.ok || missedPoint.code !== 'ELEMENT_NOT_FOUND') {
        throw new Error(`Expected ELEMENT_NOT_FOUND for point, got ${JSON.stringify(missedPoint)}`);
      }

      const missedFocus = await engine.grabElement({ sessionId, focused: true });
      expect(missedFocus.ok).toBe(false);
      if (missedFocus.ok || missedFocus.code !== 'ELEMENT_NOT_FOUND') {
        throw new Error(`Expected ELEMENT_NOT_FOUND for focused, got ${JSON.stringify(missedFocus)}`);
      }

      // 2. Navigate page directly to /captcha with visible OTP & password echo, then call grabElement
      const page = (
        engine as unknown as { sessions: Map<string, { page: import('playwright').Page }> }
      ).sessions.get(sessionId)!.page;
      await page.goto(`${baseUrl}/captcha?access_token=${synthJwt}`, {
        waitUntil: 'domcontentloaded',
      });

      const pngsBeforeCaptcha = listPngFiles(artDir).length;
      const capEventsBefore = capturedEvents.filter((e) => e.type === 'screenshot_captured').length;

      const capGrab = await engine.grabElement({ sessionId, selector: '#visible-otp-echo' });
      expect(capGrab.ok).toBe(false);
      if (capGrab.ok || capGrab.code !== 'CAPTCHA_HUMAN_TAKEOVER_REQUIRED') {
        throw new Error(`Expected CAPTCHA_HUMAN_TAKEOVER_REQUIRED, got ${JSON.stringify(capGrab)}`);
      }
      expect(capGrab.preActionScreenshot).toBeNull();
      expect(capGrab.url).toBe(`${baseUrl}/captcha?access_token=${REDACTED_VALUE}`);
      expect(listPngFiles(artDir).length).toBe(pngsBeforeCaptcha);
      expect(capturedEvents.filter((e) => e.type === 'screenshot_captured').length).toBe(
        capEventsBefore,
      );

      const previewAfterCap = await engine.previewState({ sessionId });
      expect(previewAfterCap.ok && previewAfterCap.latestScreenshot?.sha256 === baseSha).toBe(true);
      const capBlob = JSON.stringify({ capGrab, previewAfterCap, capturedEvents });
      expect(capBlob).not.toContain(synthCaptchaOtp);
      expect(capBlob).not.toContain(synthJwt);
      expect(capBlob).not.toContain(synthPwd);

      // 3. DNS Rebinding after page load -> grabElement blocks with POLICY_URL_BLOCKED
      const rebindSess = 'sess-neg-g4-rebind';
      const openRebind = await engine.openUrl({
        sessionId: rebindSess,
        url: `http://rebind.opcorbit.test:${port}/rebind-page`,
      });
      expect(openRebind.ok).toBe(true);

      rebindActive = true;
      const blockedRebind = await engine.grabElement({
        sessionId: rebindSess,
        selector: '#rebind-btn',
      });
      expect(blockedRebind.ok).toBe(false);
      if (blockedRebind.ok || blockedRebind.code !== 'POLICY_URL_BLOCKED') {
        throw new Error(`Expected POLICY_URL_BLOCKED, got ${JSON.stringify(blockedRebind)}`);
      }
      await engine.closeSession({ sessionId: rebindSess, purgeArtifacts: true });

      // 4. Persistent profile (openWithProfile) + grabElement end-to-end integration
      const profSess = 'sess-neg-g4-profile';
      const openProf = await engine.openWithProfile({
        sessionId: profSess,
        profileId: 'grab-tenant-01',
        createIfMissing: true,
        url: `${baseUrl}/grab-suite`,
      });
      expect(openProf.ok).toBe(true);

      const profGrabSafe = await engine.grabElement({
        sessionId: profSess,
        selector: '#save-action-btn',
      });
      expect(profGrabSafe.ok).toBe(true);
      if (!profGrabSafe.ok) throw new Error('profGrabSafe failed');
      expect(profGrabSafe.screenshot?.kind).toBe('element_crop');

      const profGrabPwd = await engine.grabElement({
        sessionId: profSess,
        selector: '#pwd-field',
      });
      expect(profGrabPwd.ok).toBe(true);
      if (!profGrabPwd.ok) throw new Error('profGrabPwd failed');
      expect(profGrabPwd.element.isSensitive).toBe(true);
      expect(profGrabPwd.element.value).toBe(REDACTED_VALUE);
      expect(profGrabPwd.screenshot).toBeNull();
      expect(profGrabPwd.screenshotSuppressedReason).toBe('SENSITIVE_ELEMENT_REDACTED');

      await engine.closeSession({ sessionId: profSess, purgeArtifacts: true });
    } finally {
      unsub();
      await engine.closeAllSessions({ purgeArtifacts: true });
    }
  });

  it('R1 Regression (PR3B2-N01..N07, N09, G01, G05, Bugbot #5112779425/#5112779440/#5112779449/#5112779458): closes zero-box/select/overflow masks, overlapping elements, painted placeholder/alt, repeated-tail straddle, sensitive ancestors, closed shadow, video, srcdoc, selector audit, and relative attrs', async () => {
    const events = new BrowserOpsEventEmitter();
    const capturedEvents: BrowserOpsDrawerEvent[] = [];
    const artDir = path.join(tmpDir, 'r1-regression');
    const engine = new BrowserOpsEngine({ artifactDir: artDir, headless: true }, events);
    const sessionId = 'sess-r1-reg';
    const unsub = events.onSession(sessionId, (e) => capturedEvents.push(e));

    try {
      const openRes = await engine.openUrl({ sessionId, url: `${baseUrl}/grab-r1-regression` });
      expect(openRes.ok).toBe(true);
      const page = (
        engine as unknown as { sessions: Map<string, { page: import('playwright').Page }> }
      ).sessions.get(sessionId)!.page;

      // 1. PR3B2-N01: 4 zero-box / non-enclosing / <select><option> bypasses
      const dcCard = await engine.grabElement({ sessionId, selector: '#card-dc' });
      expect(dcCard.ok).toBe(true);
      if (!dcCard.ok) throw new Error('dcCard failed');
      expect(dcCard.element.text).not.toContain(synthR1Raw);
      expect(dcCard.screenshot).toBeNull();
      expect(dcCard.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      const selOptCard1 = await engine.grabElement({ sessionId, selector: '#card-select-opt' });
      expect(selOptCard1.ok).toBe(true);
      if (!selOptCard1.ok) throw new Error('selOptCard1 failed');
      expect(selOptCard1.element.text).not.toContain(synthSkLive);
      if (selOptCard1.screenshot !== null) {
        await page.evaluate((nextVal) => {
          const opt = document.getElementById('env-opt');
          if (opt) opt.textContent = nextVal;
        }, synthSkLiveAlt);
        const selOptCard2 = await engine.grabElement({ sessionId, selector: '#card-select-opt' });
        expect(selOptCard2.ok).toBe(true);
        if (!selOptCard2.ok) throw new Error('selOptCard2 failed');
        expect(selOptCard2.screenshot?.sha256).toBe(selOptCard1.screenshot.sha256);
      } else {
        expect(selOptCard1.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');
      }

      const zeroHCard = await engine.grabElement({ sessionId, selector: '#card-zero-h' });
      expect(zeroHCard.ok).toBe(true);
      if (!zeroHCard.ok) throw new Error('zeroHCard failed');
      expect(zeroHCard.screenshot).toBeNull();
      expect(zeroHCard.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      const absChildCard = await engine.grabElement({ sessionId, selector: '#card-abs-child' });
      expect(absChildCard.ok).toBe(true);
      if (!absChildCard.ok) throw new Error('absChildCard failed');
      expect(absChildCard.screenshot).toBeNull();
      expect(absChildCard.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      // 2. Bugbot #5112779425: non-descendant overlapping password input painted into target clip
      const overlapCard1 = await engine.grabElement({
        sessionId,
        selector: '#overlap-target-card',
      });
      expect(overlapCard1.ok).toBe(true);
      if (!overlapCard1.ok) throw new Error('overlapCard1 failed');
      expect(overlapCard1.element.redacted).toBe(true);
      if (overlapCard1.screenshot !== null) {
        await page.evaluate((nextPwd) => {
          const el = document.getElementById('overlapping-pwd') as HTMLInputElement | null;
          if (el) el.value = nextPwd;
        }, `${synthPwd}${synthPwd}`);
        const overlapCard2 = await engine.grabElement({
          sessionId,
          selector: '#overlap-target-card',
        });
        expect(overlapCard2.ok).toBe(true);
        if (!overlapCard2.ok) throw new Error('overlapCard2 failed');
        expect(overlapCard2.screenshot?.sha256).toBe(overlapCard1.screenshot.sha256);
      } else {
        expect(overlapCard1.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');
      }

      // 3. PR3B2-N02 + Bugbot #5112779440: painted placeholder (direct & container) + broken img alt
      const phDirect = await engine.grabElement({ sessionId, selector: '#plain-ph' });
      expect(phDirect.ok).toBe(true);
      if (!phDirect.ok) throw new Error('phDirect failed');
      expect(phDirect.element.isSensitive).toBe(true);
      expect(phDirect.element.redacted).toBe(true);
      expect(phDirect.screenshot).toBeNull();
      expect(phDirect.screenshotSuppressedReason).toBe('SENSITIVE_ELEMENT_REDACTED');

      const phCard1 = await engine.grabElement({ sessionId, selector: '#card-ph' });
      expect(phCard1.ok).toBe(true);
      if (!phCard1.ok) throw new Error('phCard1 failed');
      expect(phCard1.element.redacted).toBe(true);
      if (phCard1.screenshot !== null) {
        await page.evaluate((nextPh) => {
          document.getElementById('plain-ph')?.setAttribute('placeholder', nextPh);
        }, synthSkLiveAlt);
        const phCard2 = await engine.grabElement({ sessionId, selector: '#card-ph' });
        expect(phCard2.ok).toBe(true);
        if (!phCard2.ok) throw new Error('phCard2 failed');
        expect(phCard2.screenshot?.sha256).toBe(phCard1.screenshot.sha256);
      } else {
        expect(phCard1.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');
      }

      const imgDirect = await engine.grabElement({ sessionId, selector: '#broken-img' });
      expect(imgDirect.ok).toBe(true);
      if (!imgDirect.ok) throw new Error('imgDirect failed');
      expect(imgDirect.element.isSensitive).toBe(true);
      expect(imgDirect.screenshot).toBeNull();
      expect(imgDirect.screenshotSuppressedReason).toBe('SENSITIVE_ELEMENT_REDACTED');

      const imgCard1 = await engine.grabElement({ sessionId, selector: '#card-broken-img' });
      expect(imgCard1.ok).toBe(true);
      if (!imgCard1.ok) throw new Error('imgCard1 failed');
      expect(imgCard1.element.redacted).toBe(true);
      if (imgCard1.screenshot !== null) {
        await page.evaluate((nextAlt) => {
          document.getElementById('broken-img')?.setAttribute('alt', nextAlt);
        }, synthSkLiveAlt);
        const imgCard2 = await engine.grabElement({ sessionId, selector: '#card-broken-img' });
        expect(imgCard2.ok).toBe(true);
        if (!imgCard2.ok) throw new Error('imgCard2 failed');
        expect(imgCard2.screenshot?.sha256).toBe(imgCard1.screenshot.sha256);
      } else {
        expect(imgCard1.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');
      }

      // 4. PR3B2-N03: straddled boundary secret with repeated tail substring ("123456")
      const straddleDup = await engine.grabElement({ sessionId, selector: '#card-straddle-dup' });
      expect(straddleDup.ok).toBe(true);
      if (!straddleDup.ok) throw new Error('straddleDup failed');
      expect(straddleDup.element.redacted).toBe(true);
      expect(straddleDup.element.text).toBe(`Order 123456 ${REDACTED_VALUE}`);
      expect(straddleDup.screenshot).toBeNull();
      expect(straddleDup.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      // 5. PR3B2-N04: non-contenteditable sensitive display ancestors via selector & point + negative control <form id="password-form">
      const innerBoldSel = await engine.grabElement({ sessionId, selector: '#inner-bold' });
      expect(innerBoldSel.ok).toBe(true);
      if (!innerBoldSel.ok) throw new Error('innerBoldSel failed');
      expect(innerBoldSel.element.isSensitive).toBe(true);
      expect(innerBoldSel.element.text).toBe(REDACTED_VALUE);
      expect(innerBoldSel.screenshot).toBeNull();
      expect(innerBoldSel.screenshotSuppressedReason).toBe('SENSITIVE_ELEMENT_REDACTED');

      const boldBox = innerBoldSel.element.boundingBox!;
      const innerBoldPt = await engine.grabElement({
        sessionId,
        point: { x: boldBox.x + boldBox.width / 2, y: boldBox.y + boldBox.height / 2 },
      });
      expect(innerBoldPt.ok).toBe(true);
      if (!innerBoldPt.ok) throw new Error('innerBoldPt failed');
      expect(innerBoldPt.element.isSensitive).toBe(true);
      expect(innerBoldPt.element.text).toBe(REDACTED_VALUE);
      expect(innerBoldPt.screenshot).toBeNull();

      const innerCodeSel = await engine.grabElement({ sessionId, selector: '#inner-code' });
      expect(innerCodeSel.ok).toBe(true);
      if (!innerCodeSel.ok) throw new Error('innerCodeSel failed');
      expect(innerCodeSel.element.isSensitive).toBe(true);
      expect(innerCodeSel.element.text).toBe(REDACTED_VALUE);
      expect(innerCodeSel.screenshot).toBeNull();

      // Negative control: <form id="password-form"><button id="ok-btn">Continue</button></form> MUST remain non-sensitive with valid PNG
      const okFormBtn = await engine.grabElement({ sessionId, selector: '#ok-btn' });
      expect(okFormBtn.ok).toBe(true);
      if (!okFormBtn.ok) throw new Error('okFormBtn failed');
      expect(okFormBtn.element.isSensitive).toBe(false);
      expect(okFormBtn.element.redacted).toBe(false);
      expect(okFormBtn.element.text).toBe('Continue');
      expect(okFormBtn.screenshot).not.toBeNull();
      expect(okFormBtn.screenshot?.kind).toBe('element_crop');

      // 6. PR3B2-N05 + G01 + G05: closed shadow DOM (container, direct host, overlapping host) + <video>
      const closedCard = await engine.grabElement({ sessionId, selector: '#card-closed-sh' });
      expect(closedCard.ok).toBe(true);
      if (!closedCard.ok) throw new Error('closedCard failed');
      expect(closedCard.screenshot).toBeNull();
      expect(closedCard.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      const closedHostDirect = await engine.grabElement({
        sessionId,
        selector: '#closed-sh-host',
      });
      expect(closedHostDirect.ok).toBe(true);
      if (!closedHostDirect.ok) throw new Error('closedHostDirect failed');
      expect(closedHostDirect.screenshot).toBeNull();
      expect(closedHostDirect.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      const overlapClosed = await engine.grabElement({
        sessionId,
        selector: '#overlap-closed-target',
      });
      expect(overlapClosed.ok).toBe(true);
      if (!overlapClosed.ok) throw new Error('overlapClosed failed');
      expect(overlapClosed.screenshot).toBeNull();
      expect(overlapClosed.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      const videoCard = await engine.grabElement({ sessionId, selector: '#card-video' });
      expect(videoCard.ok).toBe(true);
      if (!videoCard.ok) throw new Error('videoCard failed');
      expect(videoCard.screenshot).toBeNull();
      expect(videoCard.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');
      expect(videoCard.element.redacted).toBe(false);

      // 7. PR3B2-N06: iframe[srcdoc] with sensitive HTML features -> full [REDACTED]
      const srcdocFrame = await engine.grabElement({ sessionId, selector: '#srcdoc-frame' });
      expect(srcdocFrame.ok).toBe(true);
      if (!srcdocFrame.ok) throw new Error('srcdocFrame failed');
      expect(srcdocFrame.element.attributes.srcdoc).toBe(REDACTED_VALUE);
      expect(srcdocFrame.element.redacted).toBe(true);
      expect(srcdocFrame.screenshot).toBeNull();

      // 8. PR3B2-N07: CSS substring selectors (*=, ^=, $=) & unclosed quotes -> 0 plaintext in reason & previewState.recentActions
      const badSubstr1 = await engine.grabElement({
        sessionId,
        selector: `button[data-token*="${synthR1SubstrTok}"[[[`,
      });
      expect(badSubstr1.ok).toBe(false);
      if (badSubstr1.ok || badSubstr1.code !== 'INVALID_SELECTOR') {
        throw new Error(`Expected INVALID_SELECTOR, got ${JSON.stringify(badSubstr1)}`);
      }
      expect(badSubstr1.reason).toBe('Invalid CSS selector syntax');

      const missSubstr2 = await engine.grabElement({
        sessionId,
        selector: `button[data-token*="${synthR1SubstrTok}"]`,
      });
      expect(missSubstr2.ok).toBe(false);
      if (missSubstr2.ok || missSubstr2.code !== 'ELEMENT_NOT_FOUND') {
        throw new Error(`Expected ELEMENT_NOT_FOUND, got ${JSON.stringify(missSubstr2)}`);
      }

      const unclosedQuote = await engine.grabElement({
        sessionId,
        selector: `button[data-token="${synthR1SubstrTok}`,
      });
      expect(unclosedQuote.ok).toBe(false);
      if (
        unclosedQuote.ok ||
        (unclosedQuote.code !== 'ELEMENT_NOT_FOUND' && unclosedQuote.code !== 'INVALID_SELECTOR')
      ) {
        throw new Error(`Expected ELEMENT_NOT_FOUND/INVALID_SELECTOR, got ${JSON.stringify(unclosedQuote)}`);
      }

      // 9. Bugbot #5112779449: non-URL relative URL attrs + benign English question + title redaction flag
      const relAttrRes = await engine.grabElement({
        sessionId,
        selector: '#rel-attr-el',
        maxAttributes: 2,
      });
      expect(relAttrRes.ok).toBe(true);
      if (!relAttrRes.ok) throw new Error('relAttrRes failed');
      expect(relAttrRes.element.redacted).toBe(true);

      const relAttrFull = await engine.grabElement({ sessionId, selector: '#rel-attr-el' });
      expect(relAttrFull.ok).toBe(true);
      if (!relAttrFull.ok) throw new Error('relAttrFull failed');
      expect(relAttrFull.element.attributes['data-next']).toBe(`login?code=${REDACTED_VALUE}&tab=1`);
      expect(relAttrFull.element.attributes['data-back']).toBe(`../cb?sid=${REDACTED_VALUE}`);
      expect(relAttrFull.element.attributes['data-help']).toBe('Need help? Email us');

      // 10. PR3B2-N09: multiple labels + aria-labelledby merged -> sensitive input detected even when <label for> is benign "Info"
      const multiLbl = await engine.grabElement({ sessionId, selector: '#multi-lbl-inp' });
      expect(multiLbl.ok).toBe(true);
      if (!multiLbl.ok) throw new Error('multiLbl failed');
      expect(multiLbl.element.isSensitive).toBe(true);
      expect(multiLbl.element.value).toBe(REDACTED_VALUE);
      expect(multiLbl.screenshot).toBeNull();
      expect(multiLbl.screenshotSuppressedReason).toBe('SENSITIVE_ELEMENT_REDACTED');

      const preview = await engine.previewState({ sessionId });
      expect(preview.ok).toBe(true);
      const r1AuditBlob = JSON.stringify({
        dcCard,
        selOptCard1,
        zeroHCard,
        absChildCard,
        overlapCard1,
        phDirect,
        phCard1,
        imgDirect,
        imgCard1,
        straddleDup,
        innerBoldSel,
        innerBoldPt,
        innerCodeSel,
        closedCard,
        closedHostDirect,
        overlapClosed,
        srcdocFrame,
        badSubstr1,
        missSubstr2,
        unclosedQuote,
        relAttrRes,
        relAttrFull,
        multiLbl,
        preview,
        capturedEvents,
      });

      for (const secret of [
        synthR1Raw,
        synthR1RawAlt,
        synthR1SubstrTok,
        synthR1Code,
        synthR1Sid,
        synthSkLive,
        synthSkLiveAlt,
        synthPwd,
        '556677',
      ]) {
        expect(r1AuditBlob, `R1 regression must never leak ${secret}`).not.toContain(secret);
      }
    } finally {
      unsub();
      await engine.closeAllSessions({ purgeArtifacts: true });
    }
  });

  it('R2 Regression (PR3B2-R2-01..03, R2-G01..G03, Bugbot #5112904604/#5112904610/#5112904619/#5112904628): closes overflowing/zero-height/display:contents/select/open-shadow/pseudo overlap bypasses, closed-shadow escape & nesting, and container ancestor propagation without breaking negative controls', async () => {
    const events = new BrowserOpsEventEmitter();
    const capturedEvents: BrowserOpsDrawerEvent[] = [];
    const artDir = path.join(tmpDir, 'r2-regression');
    const engine = new BrowserOpsEngine({ artifactDir: artDir, headless: true }, events);
    const sessionId = 'sess-r2-reg';
    const closedSessionId = 'sess-r2-closed';
    const unsub = events.onSession(sessionId, (e) => capturedEvents.push(e));

    try {
      const openRes = await engine.openUrl({ sessionId, url: `${baseUrl}/grab-r2-regression` });
      expect(openRes.ok).toBe(true);
      const page = (
        engine as unknown as { sessions: Map<string, { page: import('playwright').Page }> }
      ).sessions.get(sessionId)!.page;

      // Negative control: clean button at top is NOT false-suppressed by distant ::before/::after secrets
      const cleanTop = await engine.grabElement({ sessionId, selector: '#r2-clean-btn' });
      expect(cleanTop.ok).toBe(true);
      if (!cleanTop.ok) throw new Error('cleanTop failed');
      expect(cleanTop.element.isSensitive).toBe(false);
      expect(cleanTop.element.redacted).toBe(false);
      expect(cleanTop.screenshot).not.toBeNull();
      expect(cleanTop.screenshotSuppressedReason).toBeNull();

      // 1. Overflowing neighbor text (5px box outside clip crossing target, pattern & wrapped sensitive ancestor)
      const ovOverflow = await engine.grabElement({ sessionId, selector: '#ov-target-overflow' });
      expect(ovOverflow.ok).toBe(true);
      if (!ovOverflow.ok) throw new Error('ovOverflow failed');
      expect(ovOverflow.element.redacted).toBe(true);
      expect(ovOverflow.screenshot).toBeNull();
      expect(ovOverflow.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      const ovWrap = await engine.grabElement({ sessionId, selector: '#ov-target-wrap' });
      expect(ovWrap.ok).toBe(true);
      if (!ovWrap.ok) throw new Error('ovWrap failed');
      expect(ovWrap.element.redacted).toBe(true);
      expect(ovWrap.screenshot).toBeNull();
      expect(ovWrap.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      // 2. Zero-height (height:0) & display:contents non-descendant direct text (id-sensitive & pattern-only)
      const ovZeroDirect = await engine.grabElement({
        sessionId,
        selector: '#ov-target-zero-direct',
      });
      expect(ovZeroDirect.ok).toBe(true);
      if (!ovZeroDirect.ok) throw new Error('ovZeroDirect failed');
      expect(ovZeroDirect.element.redacted).toBe(true);
      expect(ovZeroDirect.screenshot).toBeNull();
      expect(ovZeroDirect.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      const ovDcId = await engine.grabElement({ sessionId, selector: '#ov-target-dc-id' });
      expect(ovDcId.ok).toBe(true);
      if (!ovDcId.ok) throw new Error('ovDcId failed');
      expect(ovDcId.element.redacted).toBe(true);
      expect(ovDcId.screenshot).toBeNull();
      expect(ovDcId.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      const ovDcPat = await engine.grabElement({ sessionId, selector: '#ov-target-dc-pattern' });
      expect(ovDcPat.ok).toBe(true);
      if (!ovDcPat.ok) throw new Error('ovDcPat failed');
      expect(ovDcPat.element.redacted).toBe(true);
      expect(ovDcPat.screenshot).toBeNull();
      expect(ovDcPat.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      // 3. Overlapping <select><option> sensitive text -> masked (equal-width mutation SHA locked) or suppressed
      const ovSel1 = await engine.grabElement({ sessionId, selector: '#ov-target-select' });
      expect(ovSel1.ok).toBe(true);
      if (!ovSel1.ok) throw new Error('ovSel1 failed');
      expect(ovSel1.element.redacted).toBe(true);
      if (ovSel1.screenshot !== null) {
        await page.evaluate((nextVal) => {
          const opt = document.getElementById('ov-select-opt');
          if (opt) opt.textContent = nextVal;
        }, synthSkLiveAlt);
        const ovSel2 = await engine.grabElement({ sessionId, selector: '#ov-target-select' });
        expect(ovSel2.ok).toBe(true);
        if (!ovSel2.ok) throw new Error('ovSel2 failed');
        expect(ovSel2.screenshot?.sha256).toBe(ovSel1.screenshot.sha256);
      } else {
        expect(ovSel1.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');
      }

      // 4. Open shadowRoot direct text overlap (both non-ancestor host and target ancestor host)
      const ovOsh = await engine.grabElement({ sessionId, selector: '#ov-target-osh' });
      expect(ovOsh.ok).toBe(true);
      if (!ovOsh.ok) throw new Error('ovOsh failed');
      expect(ovOsh.element.redacted).toBe(true);
      expect(ovOsh.screenshot).toBeNull();
      expect(ovOsh.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      const ancOsh = await engine.grabElement({ sessionId, selector: '#anc-osh-target' });
      expect(ancOsh.ok).toBe(true);
      if (!ancOsh.ok) throw new Error('ancOsh failed');
      expect(ancOsh.element.redacted).toBe(true);
      expect(ancOsh.screenshot).toBeNull();
      expect(ancOsh.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      // 5. Non-descendant ::before / ::after pseudo-element secrets + overflowing ::before + subtree ::before
      const beforeTarget = await engine.grabElement({ sessionId, selector: '#before-target' });
      expect(beforeTarget.ok).toBe(true);
      if (!beforeTarget.ok) throw new Error('beforeTarget failed');
      expect(beforeTarget.element.redacted).toBe(true);
      expect(beforeTarget.screenshot).toBeNull();
      expect(beforeTarget.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      const afterTarget = await engine.grabElement({ sessionId, selector: '#after-target' });
      expect(afterTarget.ok).toBe(true);
      if (!afterTarget.ok) throw new Error('afterTarget failed');
      expect(afterTarget.element.redacted).toBe(true);
      expect(afterTarget.screenshot).toBeNull();
      expect(afterTarget.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      const beforeOverflow = await engine.grabElement({
        sessionId,
        selector: '#before-overflow-target',
      });
      expect(beforeOverflow.ok).toBe(true);
      if (!beforeOverflow.ok) throw new Error('beforeOverflow failed');
      expect(beforeOverflow.element.redacted).toBe(true);
      expect(beforeOverflow.screenshot).toBeNull();
      expect(beforeOverflow.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      const visHiddenPseudo = await engine.grabElement({
        sessionId,
        selector: '#vis-hidden-pseudo-target',
      });
      expect(visHiddenPseudo.ok).toBe(true);
      if (!visHiddenPseudo.ok) throw new Error('visHiddenPseudo failed');
      expect(visHiddenPseudo.element.redacted).toBe(true);
      expect(visHiddenPseudo.screenshot).toBeNull();
      expect(visHiddenPseudo.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      const subBefore = await engine.grabElement({ sessionId, selector: '#sub-before-card' });
      expect(subBefore.ok).toBe(true);
      if (!subBefore.ok) throw new Error('subBefore failed');
      expect(subBefore.element.redacted).toBe(true);
      expect(subBefore.screenshot).toBeNull();
      expect(subBefore.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      // 7. Container ancestor propagation (<section>, <tr>, <article>, <fieldset>, <dialog>, explicit data-secret) + button negative controls
      for (const sel of [
        '#sec-p',
        '#sec-td',
        '#sec-art-span',
        '#sec-fs-p',
        '#sec-dlg-p',
        '#sec-attr-p',
      ]) {
        const res = await engine.grabElement({ sessionId, selector: sel });
        expect(res.ok, `${sel} grab ok`).toBe(true);
        if (!res.ok) throw new Error(`${sel} failed`);
        expect(res.element.isSensitive, `${sel} isSensitive`).toBe(true);
        expect(res.element.redacted, `${sel} redacted`).toBe(true);
        expect(res.element.text, `${sel} text`).toBe(REDACTED_VALUE);
        expect(res.screenshot, `${sel} screenshot`).toBeNull();
        expect(res.screenshotSuppressedReason, `${sel} reason`).toBe('SENSITIVE_ELEMENT_REDACTED');
      }

      const r2OkBtn = await engine.grabElement({ sessionId, selector: '#r2-ok-btn' });
      expect(r2OkBtn.ok).toBe(true);
      if (!r2OkBtn.ok) throw new Error('r2OkBtn failed');
      expect(r2OkBtn.element.isSensitive).toBe(false);
      expect(r2OkBtn.element.redacted).toBe(false);
      expect(r2OkBtn.element.text).toBe('Continue');
      expect(r2OkBtn.screenshot).not.toBeNull();

      const r2SecCopyBtn = await engine.grabElement({ sessionId, selector: '#r2-sec-copy-btn' });
      expect(r2SecCopyBtn.ok).toBe(true);
      if (!r2SecCopyBtn.ok) throw new Error('r2SecCopyBtn failed');
      expect(r2SecCopyBtn.element.isSensitive).toBe(false);
      expect(r2SecCopyBtn.element.redacted).toBe(false);
      expect(r2SecCopyBtn.element.text).toBe('Copy');
      expect(r2SecCopyBtn.screenshot).not.toBeNull();

      // 6. Closed shadow DOM overflow escape, nested closed-inside-closed, scrolled overflow, plus far-away & user-agent negative controls
      const openClosedRes = await engine.openUrl({
        sessionId: closedSessionId,
        url: `${baseUrl}/grab-r2-closed-shadow`,
      });
      expect(openClosedRes.ok).toBe(true);
      const closedPage = (
        engine as unknown as { sessions: Map<string, { page: import('playwright').Page }> }
      ).sessions.get(closedSessionId)!.page;

      const farClean = await engine.grabElement({
        sessionId: closedSessionId,
        selector: '#far-clean-target',
      });
      expect(farClean.ok).toBe(true);
      if (!farClean.ok) throw new Error('farClean failed');
      expect(farClean.element.redacted).toBe(false);
      expect(farClean.screenshot).not.toBeNull();
      expect(farClean.screenshotSuppressedReason).toBeNull();

      const uaInput = await engine.grabElement({
        sessionId: closedSessionId,
        selector: '#ua-text-input',
      });
      expect(uaInput.ok).toBe(true);
      if (!uaInput.ok) throw new Error('uaInput failed');
      expect(uaInput.element.redacted).toBe(false);
      expect(uaInput.screenshot).not.toBeNull();
      expect(uaInput.screenshotSuppressedReason).toBeNull();

      const closedEscape = await engine.grabElement({
        sessionId: closedSessionId,
        selector: '#closed-escape-target',
      });
      expect(closedEscape.ok).toBe(true);
      if (!closedEscape.ok) throw new Error('closedEscape failed');
      expect(closedEscape.screenshot).toBeNull();
      expect(closedEscape.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      const nestedClosed = await engine.grabElement({
        sessionId: closedSessionId,
        selector: '#nested-closed-target',
      });
      expect(nestedClosed.ok).toBe(true);
      if (!nestedClosed.ok) throw new Error('nestedClosed failed');
      expect(nestedClosed.screenshot).toBeNull();
      expect(nestedClosed.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      await closedPage.evaluate(() => window.scrollTo(0, 600));
      const scrolledClosed = await engine.grabElement({
        sessionId: closedSessionId,
        selector: '#scrolled-closed-target',
      });
      expect(scrolledClosed.ok).toBe(true);
      if (!scrolledClosed.ok) throw new Error('scrolledClosed failed');
      expect(scrolledClosed.screenshot).toBeNull();
      expect(scrolledClosed.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      const pseudoClosed = await engine.grabElement({
        sessionId: closedSessionId,
        selector: '#pseudo-closed-target',
      });
      expect(pseudoClosed.ok).toBe(true);
      if (!pseudoClosed.ok) throw new Error('pseudoClosed failed');
      expect(pseudoClosed.screenshot).toBeNull();
      expect(pseudoClosed.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      const r2AuditBlob = JSON.stringify({
        ovOverflow,
        ovWrap,
        ovZeroDirect,
        ovDcId,
        ovDcPat,
        ovSel1,
        ovOsh,
        ancOsh,
        beforeTarget,
        afterTarget,
        beforeOverflow,
        subBefore,
        closedEscape,
        nestedClosed,
        scrolledClosed,
        capturedEvents,
      });

      for (const secret of [
        synthSkLive,
        synthSkLiveAlt,
        synthR1Raw,
        synthR2Before,
        synthR2After,
        synthR2Dc,
        synthR2Osh,
        synthR2Closed,
        synthR2Nested,
        synthDataSec,
        synthPwd,
      ]) {
        expect(r2AuditBlob, `R2 regression must never leak ${secret}`).not.toContain(secret);
      }
    } finally {
      unsub();
      await engine.closeAllSessions({ purgeArtifacts: true });
    }
  });

  it('R3 Regression (PR3B2-R3-01, PR3B2-R3-02, PR3B2-R3-G01, Bugbot #5113072986/#5113072992/#5113072996): closes inherited ancestor text, container pseudo attr/descriptor, pseudo padding/border bounds, and ::marker secrets without false positives on forms or normal lists', async () => {
    const events = new BrowserOpsEventEmitter();
    const capturedEvents: BrowserOpsDrawerEvent[] = [];
    const artDir = path.join(tmpDir, 'r3-regression');
    const engine = new BrowserOpsEngine({ artifactDir: artDir, headless: true }, events);
    const sessionId = 'sess-r3-reg';
    const unsub = events.onSession(sessionId, (e) => capturedEvents.push(e));

    try {
      const openRes = await engine.openUrl({ sessionId, url: `${baseUrl}/grab-r3-regression` });
      expect(openRes.ok).toBe(true);

      // 1a. PR3B2-R3-01a (Bugbot #5113072986): benign intermediate ancestor text under sensitive <section> overlapping <button>
      const rt2Btn = await engine.grabElement({ sessionId, selector: '#rt2-btn' });
      expect(rt2Btn.ok).toBe(true);
      if (!rt2Btn.ok) throw new Error('rt2Btn failed');
      expect(rt2Btn.element.redacted).toBe(true);
      expect(rt2Btn.screenshot).toBeNull();
      expect(rt2Btn.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      // 1b. PR3B2-R3-01b (Bugbot #5113072992): <section data-secret>::before & <section aria-label="API Secret">::before overlapping <button>
      const rt3Attr = await engine.grabElement({ sessionId, selector: '#rt3-btn-attr' });
      expect(rt3Attr.ok).toBe(true);
      if (!rt3Attr.ok) throw new Error('rt3Attr failed');
      expect(rt3Attr.element.redacted).toBe(true);
      expect(rt3Attr.screenshot).toBeNull();
      expect(rt3Attr.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      const rt3Aria = await engine.grabElement({ sessionId, selector: '#rt3-btn-aria' });
      expect(rt3Aria.ok).toBe(true);
      if (!rt3Aria.ok) throw new Error('rt3Aria failed');
      expect(rt3Aria.element.redacted).toBe(true);
      expect(rt3Aria.screenshot).toBeNull();
      expect(rt3Aria.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      // 3. Critical negative control: <form name="password-form"> with harmless ::before { content: "Login" } -> <button> stays clean & captured
      const r3OkBtn = await engine.grabElement({ sessionId, selector: '#r3-ok-btn' });
      expect(r3OkBtn.ok).toBe(true);
      if (!r3OkBtn.ok) throw new Error('r3OkBtn failed');
      expect(r3OkBtn.element.isSensitive).toBe(false);
      expect(r3OkBtn.element.redacted).toBe(false);
      expect(r3OkBtn.element.text).toBe('Continue');
      expect(r3OkBtn.screenshot).not.toBeNull();
      expect(r3OkBtn.screenshotSuppressedReason).toBeNull();

      // 4. PR3B2-R3-02 (Bugbot #5113072996): ::before pushed into clip by padding-top, padding-left, and border-left
      for (const sel of ['#padtop-tgt', '#padleft-tgt', '#borderleft-tgt']) {
        const res = await engine.grabElement({ sessionId, selector: sel });
        expect(res.ok, `${sel} ok`).toBe(true);
        if (!res.ok) throw new Error(`${sel} failed`);
        expect(res.element.redacted, `${sel} redacted`).toBe(true);
        expect(res.screenshot, `${sel} screenshot`).toBeNull();
        expect(res.screenshotSuppressedReason, `${sel} reason`).toBe(
          'SENSITIVE_DESCENDANT_UNMASKABLE',
        );
      }

      // 5a & 5b. PR3B2-R3-G01: non-descendant overlapping li::marker & subtree descendant li::marker secrets
      const ovMarker = await engine.grabElement({ sessionId, selector: '#marker-target' });
      expect(ovMarker.ok).toBe(true);
      if (!ovMarker.ok) throw new Error('ovMarker failed');
      expect(ovMarker.element.redacted).toBe(true);
      expect(ovMarker.screenshot).toBeNull();
      expect(ovMarker.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      const subMarker = await engine.grabElement({ sessionId, selector: '#sub-marker-card' });
      expect(subMarker.ok).toBe(true);
      if (!subMarker.ok) throw new Error('subMarker failed');
      expect(subMarker.element.redacted).toBe(true);
      expect(subMarker.screenshot).toBeNull();
      expect(subMarker.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      // 5c. Negative controls: normal <ul><li>Safe</li></ul> & harmless custom ::marker { content: "• " } must NOT be suppressed
      const normalUl = await engine.grabElement({ sessionId, selector: '#normal-ul-card' });
      expect(normalUl.ok).toBe(true);
      if (!normalUl.ok) throw new Error('normalUl failed');
      expect(normalUl.element.redacted).toBe(false);
      expect(normalUl.screenshot).not.toBeNull();
      expect(normalUl.screenshotSuppressedReason).toBeNull();

      const harmlessMarker = await engine.grabElement({
        sessionId,
        selector: '#harmless-marker-card',
      });
      expect(harmlessMarker.ok).toBe(true);
      if (!harmlessMarker.ok) throw new Error('harmlessMarker failed');
      expect(harmlessMarker.element.redacted).toBe(false);
      expect(harmlessMarker.screenshot).not.toBeNull();
      expect(harmlessMarker.screenshotSuppressedReason).toBeNull();

      const r3AuditBlob = JSON.stringify({
        rt2Btn,
        rt3Attr,
        rt3Aria,
        r3OkBtn,
        ovMarker,
        subMarker,
        normalUl,
        harmlessMarker,
        capturedEvents,
      });

      for (const secret of [
        synthR3Rt2Raw,
        synthR3PseudoAttr,
        synthR3PadTop,
        synthR3PadLeft,
        synthR3BorderLeft,
        synthR3Marker,
        synthR3SubMarker,
        synthPwd,
      ]) {
        expect(r3AuditBlob, `R3 regression must never leak ${secret}`).not.toContain(secret);
      }
    } finally {
      unsub();
      await engine.closeAllSessions({ purgeArtifacts: true });
    }
  });

  it('R4 Regression (PR3B2-R4-01 D1/D1b/D2/D3 & PR3B2-R4-02 D5/D6): closes ancestor inline ::after after block child, sticky pseudo, white-space:pre newlines, and negative text-indent without breaking non-overlapping negative controls', async () => {
    const events = new BrowserOpsEventEmitter();
    const capturedEvents: BrowserOpsDrawerEvent[] = [];
    const artDir = path.join(tmpDir, 'r4-regression');
    const engine = new BrowserOpsEngine({ artifactDir: artDir, headless: true }, events);
    const sessionId = 'sess-r4-reg';
    const stickySessionId = 'sess-r4-sticky';
    const unsub = events.onSession(sessionId, (e) => capturedEvents.push(e));

    try {
      const openRes = await engine.openUrl({ sessionId, url: `${baseUrl}/grab-r4-regression` });
      expect(openRes.ok).toBe(true);

      // Negative control: non-overlapping decorative ::before at top of sensitive <section> stays clean & captured
      const nonOvBtn = await engine.grabElement({ sessionId, selector: '#r4-sec-nonov-btn' });
      expect(nonOvBtn.ok).toBe(true);
      if (!nonOvBtn.ok) throw new Error('nonOvBtn failed');
      expect(nonOvBtn.element.isSensitive).toBe(false);
      expect(nonOvBtn.element.redacted).toBe(false);
      expect(nonOvBtn.screenshot).not.toBeNull();
      expect(nonOvBtn.screenshotSuppressedReason).toBeNull();

      // D1, D1b, D3, D5, D6 -> all MUST fail closed with SENSITIVE_DESCENDANT_UNMASKABLE
      for (const sel of ['#d1-btn', '#d1b-btn', '#d3-btn', '#d5-tgt', '#d6-tgt']) {
        const res = await engine.grabElement({ sessionId, selector: sel });
        expect(res.ok, `${sel} ok`).toBe(true);
        if (!res.ok) throw new Error(`${sel} failed`);
        expect(res.element.redacted, `${sel} redacted`).toBe(true);
        expect(res.screenshot, `${sel} screenshot`).toBeNull();
        expect(res.screenshotSuppressedReason, `${sel} reason`).toBe(
          'SENSITIVE_DESCENDANT_UNMASKABLE',
        );
      }

      // D2: scrolled ancestor sticky ::before covering target
      const openSticky = await engine.openUrl({
        sessionId: stickySessionId,
        url: `${baseUrl}/grab-r4-sticky`,
      });
      expect(openSticky.ok).toBe(true);
      const stickyPage = (
        engine as unknown as { sessions: Map<string, { page: import('playwright').Page }> }
      ).sessions.get(stickySessionId)!.page;
      await stickyPage.evaluate(() => window.scrollTo(0, 400));

      const d2Btn = await engine.grabElement({ sessionId: stickySessionId, selector: '#d2-btn' });
      expect(d2Btn.ok).toBe(true);
      if (!d2Btn.ok) throw new Error('d2Btn failed');
      expect(d2Btn.element.redacted).toBe(true);
      expect(d2Btn.screenshot).toBeNull();
      expect(d2Btn.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      const r4AuditBlob = JSON.stringify({ nonOvBtn, d2Btn, capturedEvents });
      for (const secret of [
        synthR4Aftb,
        synthR4AftbRaw,
        synthR4Sticky,
        synthR4Pren,
        synthR4NegInd,
        synthR4SibNew,
      ]) {
        expect(r4AuditBlob, `R4 regression must never leak ${secret}`).not.toContain(secret);
      }
    } finally {
      unsub();
      await engine.closeAllSessions({ purgeArtifacts: true });
    }
  });

  it('R4V-01/R4V-02: checks both painted edges and an overflowing final line (R1-F06 sibling and text tail)', async () => {
    const engine = new BrowserOpsEngine({ artifactDir: path.join(tmpDir, 'r4v-geometry'), headless: true });
    const sessionId = 'sess-r4v-geometry';
    try {
      expect((await engine.openUrl({ sessionId, url: `${baseUrl}/grab-r4-regression` })).ok).toBe(true);
      const page = (engine as unknown as { sessions: Map<string, { page: import('playwright').Page }> })
        .sessions.get(sessionId)!.page;
      await page.setContent(`<style>
        body { margin: 0; font: 12px/16px monospace; }
        .probe { position: absolute; width: 32px; height: 14px; }
        .lane { position: relative; height: 120px; }
        .positioned { display: block; width: 1px; height: 1px; }
        .positioned::before {
          content: "${synthR4NegInd}\\A ${synthR4NegInd}"; left: 800px; top: 36px;
          width: 24px; text-indent: -780px; white-space: pre;
        }
        #fixed::before { position: fixed; }
        #absolute::before { position: absolute; }
        #line, .tail { position: relative; width: 110px; text-indent: -8px; white-space: nowrap; }
        #line::after, .tail::after { content: "${synthR4NegInd}"; }
      </style>
      ${['fixed', 'absolute'].map((position) => `<div class="lane">
        <i id="${position}" class="positioned"></i>
        <div class="probe" id="${position}-left" style="left:25px;top:37px"></div>
        <div class="probe" id="${position}-right" style="left:860px;top:53px"></div>
      </div>`).join('')}
      <div id="line"><span style="display:inline-block;width:540px">Lead</span><div
        class="probe" id="line-right" style="left:555px;top:0"></div></div>
      <div class="lane"><div class="tail"><span style="display:inline-block;width:540px">Lead</span></div>
        <div class="probe" id="sibling-right" style="left:555px;top:0"></div>
        <div class="probe" id="sibling-clear" style="left:1150px;top:0"></div></div>
      <div class="tail">${'M'.repeat(75)}<div class="probe" id="text-right" style="left:555px;top:0"></div></div>
      <div class="probe" id="clear" style="left:1100px;top:105px"></div>`);

      const ids = ['fixed-left', 'fixed-right', 'absolute-left', 'absolute-right', 'line-right', 'sibling-right', 'text-right'];
      const crop = (id: string) => page.locator(`#${id}`).screenshot();
      const painted = [];
      for (const id of ids) painted.push(await crop(id));
      const hidePseudos = await page.addStyleTag({ content: '.positioned::before, #line::after, .tail::after { visibility:hidden }' });
      for (const [index, id] of ids.entries()) {
        expect((await crop(id)).equals(painted[index]!), `${id} contains painted pseudo text`).toBe(false);
      }
      await hidePseudos.evaluate((style) => style.parentNode?.removeChild(style));

      for (const id of ids) {
        const result = await engine.grabElement({ sessionId, selector: `#${id}` });
        expect.soft(result, id).toMatchObject({
          ok: true,
          element: { redacted: true },
          screenshot: null,
          screenshotSuppressedReason: 'SENSITIVE_DESCENDANT_UNMASKABLE',
        });
      }
      expect(await engine.grabElement({ sessionId, selector: '#sibling-clear' })).toMatchObject({
        ok: true, element: { redacted: false }, screenshot: { kind: 'element_crop' },
      });
      const clear = await engine.grabElement({ sessionId, selector: '#clear' });
      expect(clear).toMatchObject({ ok: true, element: { redacted: false }, screenshot: { kind: 'element_crop' } });
    } finally {
      await engine.closeAllSessions({ purgeArtifacts: true });
    }
  });

  it('keeps crop and metadata guards across CSSOM, HTML attributes, and text boundaries', async () => {
    const engine = new BrowserOpsEngine({ artifactDir: path.join(tmpDir, 'r4v-redaction'), headless: true });
    const sessionId = 'sess-r4v-redaction';
    const prefix = synthR4NegInd.slice(0, 3);
    const suffix = synthR4NegInd.slice(3);
    try {
      expect((await engine.openUrl({ sessionId, url: `${baseUrl}/grab-r4-regression` })).ok).toBe(true);
      const page = (engine as unknown as { sessions: Map<string, { page: import('playwright').Page }> })
        .sessions.get(sessionId)!.page;
      await page.setContent(`
        <style>#mixed::before { content: "${prefix}" attr(data-part) "${suffix.slice(-4)}"; }</style>
        <iframe id="srcdoc-url" sandbox srcdoc="<a href=/preview?view=1&amp;%74oken=sample-value>Preview</a>"></iframe>
        <iframe id="srcdoc-clear" sandbox srcdoc="<a href=/preview?view=1>Preview</a>"></iframe>
        <div id="mixed" data-part="${suffix.slice(0, -4)}">Caption</div>
        <div id="masked"><span>Order ${prefix}</span><span>${suffix} ${synthSkLiveAlt} masked words</span></div>
        <div style="position:relative;height:50px">
          <div id="cross" style="width:180px;height:40px"><span>${prefix}</span></div>
          <span style="position:absolute;top:0;left:20px">${suffix}</span>
        </div>
        <div id="flex" style="display:flex"><div style="order:2">${suffix}</div><div style="order:1">${prefix}</div></div>
        <div id="flex-clear" style="display:flex"><span style="order:2">World</span><span style="order:1">Hello</span></div>`);

      const grab = (id: string) => engine.grabElement({ sessionId, selector: `#${id}` });
      expect.soft(await grab('srcdoc-url')).toMatchObject({
        ok: true, element: { redacted: true, attributes: { srcdoc: REDACTED_VALUE } },
      });
      expect(await grab('srcdoc-clear')).toMatchObject({
        ok: true, element: { attributes: { srcdoc: '<a href=/preview?view=1>Preview</a>' } },
      });
      expect(await grab('mixed')).toMatchObject({
        ok: true, element: { isSensitive: true }, screenshot: null,
        screenshotSuppressedReason: 'SENSITIVE_ELEMENT_REDACTED',
      });
      expect.soft(await grab('masked')).toMatchObject({
        ok: true, element: { text: REDACTED_VALUE }, screenshotSuppressedReason: 'SENSITIVE_DESCENDANT_UNMASKABLE',
      });
      for (const id of ['cross', 'flex']) {
        expect.soft(await grab(id), id).toMatchObject({
          ok: true, element: { redacted: true }, screenshot: null,
          screenshotSuppressedReason: 'SENSITIVE_DESCENDANT_UNMASKABLE',
        });
      }
      expect.soft(await grab('flex')).toMatchObject({
        ok: true, element: { text: REDACTED_VALUE, aria: { accessibleName: REDACTED_VALUE } },
      });
      expect(await grab('flex-clear')).toMatchObject({
        ok: true, element: { redacted: false, text: 'WorldHello' }, screenshot: { kind: 'element_crop' },
      });
    } finally {
      await engine.closeAllSessions({ purgeArtifacts: true });
    }
  });

  async function withProbePage(
    sessionId: string,
    check: (page: import('playwright').Page, grab: (id: string) => ReturnType<BrowserOpsEngine['grabElement']>) => Promise<void>,
  ) {
    const engine = new BrowserOpsEngine({ artifactDir: path.join(tmpDir, sessionId), headless: true });
    try {
      expect((await engine.openUrl({ sessionId, url: `${baseUrl}/grab-r4-regression` })).ok).toBe(true);
      const page = (engine as unknown as { sessions: Map<string, { page: import('playwright').Page }> })
        .sessions.get(sessionId)!.page;
      await check(page, (id) => engine.grabElement({ sessionId, selector: `#${id}` }));
    } finally {
      await engine.closeAllSessions({ purgeArtifacts: true });
    }
  }

  it('R1-F01/F02 redacts visual flex and grid runs in text, accessible name and crop', async () => {
    await withProbePage('visual-runs', async (page, grab) => {
      const a = `<div>${synthR4NegInd.slice(0, 3)}</div>`;
      const b = `<div>${synthR4NegInd.slice(3)}</div>`;
      const ordered = b.replace('<div>', '<div style="order:1">');
      await page.setContent(`<style>section {display:flex} .grid {display:grid;grid-auto-flow:column}</style>
        <section id="reverse" style="flex-direction:row-reverse">${b}${a}</section>
        <section id="column" style="flex-direction:column-reverse">${a.replace('<div>', '<div style="order:2">')}${b}</section>
        <section id="default">${a}${b}</section>
        <section id="grid" class="grid">${ordered}${a}</section>
        <section id="contents"><div style="display:contents">${ordered}</div>${a}</section>
        <section id="label"><span>Label</span>${a}${b}</section>
        <section id="spacing"><span>Bearer</span><span>abcdef12</span></section>
        <section id="grid-clear" class="grid"><div style="order:1">Blue</div><div>Sky</div></section>
        <section id="reverse-clear" style="flex-direction:row-reverse"><div>Blue</div><div>Sky</div></section>`);
      for (const id of ['reverse', 'column', 'default', 'grid', 'contents', 'label', 'spacing']) {
        expect.soft(await grab(id), id).toMatchObject({
          ok: true, element: { redacted: true, text: REDACTED_VALUE, aria: { accessibleName: REDACTED_VALUE } },
          screenshot: null, screenshotSuppressedReason: 'SENSITIVE_DESCENDANT_UNMASKABLE',
        });
      }
      for (const id of ['grid-clear', 'reverse-clear']) {
        expect(await grab(id)).toMatchObject({ ok: true, element: { redacted: false }, screenshot: { kind: 'element_crop' } });
      }
    });
  });

  it('R1-F04 scans inert srcdoc URL carriers and fails closed beyond the nesting limit', async () => {
    await withProbePage('inert-urls', async (page, grab) => {
      const url = '/preview?view=1&amp;%74oken=sample-value';
      const probes = [
        `<img srcset="/safe 1x, ${url} 2x">`, `<link imagesrcset="/safe 1x, ${url} 2x">`,
        `<a ping="/safe ${url}">link</a>`, `<svg><use xlink:href="${url}"/></svg>`,
        `<body background="${url}"></body>`, `<table background="${url}"></table>`, `<div style="background:url('${url}')"></div>`,
        `<iframe srcdoc="&lt;a href='${url}'&gt;link&lt;/a&gt;"></iframe>`,
        `<template><img src="${url}"></template>`, '<template>'.repeat(6) + 'deep' + '</template>'.repeat(6),
      ];
      const clear = '<template><a ping="/a /b">link</a></template><img src="/inert"><script>window.probeRan=true</script>';
      await page.setContent('<div id="probe">Preview</div>');
      const requests: string[] = [];
      page.on('request', (request) => requests.push(request.url()));
      for (const srcdoc of [...probes, clear]) {
        await page.locator('#probe').evaluate((el, html) => el.setAttribute('srcdoc', html), srcdoc);
        expect.soft(await grab('probe'), srcdoc).toMatchObject({
          ok: true, element: { redacted: srcdoc !== clear, attributes: { srcdoc: srcdoc === clear ? clear : REDACTED_VALUE } },
        });
      }
      expect(requests).toEqual([]);
      expect(await page.evaluate(() => 'probeRan' in window)).toBe(false);
    });
  });

  it('R1-F05/F07 checks out-of-order overlaps and painted target fragments', async () => {
    await withProbePage('painted-parts', async (page, grab) => {
      const prefix = synthR4NegInd.slice(0, 3);
      const suffix = synthR4NegInd.slice(3);
      await page.setContent(`<style>
        section {position:relative;height:60px;font:14px/22px monospace}
        section > * {position:absolute;top:0}
        section > [id] {left:0;width:220px;height:32px;padding-left:28px}
        #pseudo-cross::before {content:"${prefix}"}
      </style>
      <section><span style="left:70px">${suffix.slice(5)}</span><div id="middle">${suffix.slice(0, 5)}</div>
        <span style="left:2px">${prefix}</span></section>
      <section><span style="left:70px">abcde</span><div id="gap">live-</div>
        <span style="left:2px">${prefix}</span></section>
      ${[`<input id="value-cross" value="${prefix}">`, `<input id="hint-cross" placeholder="${prefix}">`,
         `<img id="alt-cross" alt="${prefix}">`, '<div id="pseudo-cross"></div>', '<div id="clean">hello</div>']
        .map((target) => `<section>${target}<span style="left:60px">${suffix}</span></section>`).join('')}`);
      for (const id of ['middle', 'gap', 'value-cross', 'hint-cross', 'alt-cross', 'pseudo-cross']) {
        expect.soft(await grab(id), id).toMatchObject({
          ok: true, element: { redacted: true }, screenshot: null, screenshotSuppressedReason: 'SENSITIVE_DESCENDANT_UNMASKABLE',
        });
      }
      expect(await grab('clean')).toMatchObject({ ok: true, element: { redacted: false }, screenshot: { kind: 'element_crop' } });
    });
  });

  it('R2-F01/F02 parses body attributes and stylesheet URLs without fetching or executing srcdoc', async () => {
    await withProbePage('inert-document', async (page, grab) => {
      // Use an inert host so only the extractor parses the document.
      await page.setContent('<div id="probe">Preview</div>');
      const url = '/hit?view=1&%74oken=sample-value';
      const clear = '<style>@import "/hit.css";body{background:url(/hit)}</style>' +
        '<link rel="stylesheet" href="/hit"><img src="/hit"><iframe src="/hit"></iframe>' +
        '<script>window.probeRan=true</script>';
      const requests: string[] = [];
      page.on('request', (request) => requests.push(request.url()));
      const received = (req: http.IncomingMessage) => requests.push(req.url ?? '');
      server.on('request', received);
      try {
        for (const srcdoc of [
          `<body/background="${url.replace('&', '&amp;')}">hi</body>`,
          `<style>body{background:url('${url}')}</style>`,
          `<style>@import "${url}";</style>`,
          `<template><style>@import '${url}';</style></template>`,
          `<iframe srcdoc="&lt;style&gt;@import '${url}';&lt;/style&gt;"></iframe>`, clear,
        ]) {
          await page.locator('#probe').evaluate((el, html) => el.setAttribute('srcdoc', html), srcdoc);
          expect.soft(await grab('probe'), srcdoc).toMatchObject({
            ok: true, element: { redacted: srcdoc !== clear, attributes: { srcdoc: srcdoc === clear ? clear : REDACTED_VALUE } },
          });
        }
        expect(await page.evaluate(() => 'probeRan' in window)).toBe(false);
        expect(requests).toEqual([]);
      } finally {
        server.off('request', received);
      }
    });
  });

  it('R2-N01 joins visible descendant carriers with external text and preserves clean crops', async () => {
    await withProbePage('nested-carriers', async (page, grab) => {
      const prefix = synthR4NegInd.slice(0, 3);
      const suffix = synthR4NegInd.slice(3);
      const carriers = [
        `<img alt="${prefix}">`, `<input placeholder="${prefix}">`, `<input value="${prefix}">`,
        '<span class="before"></span>', '<span class="after"></span>',
      ];
      const controls = [
        '<input value="hello">', `<input style="visibility:hidden" value="${prefix}">`,
        '<span style="opacity:0"><span class="before"></span></span>',
        `<img style="display:none" alt="${prefix}">`,
        `<input style="position:absolute;left:260px" placeholder="${prefix}">`,
        '<div style="content-visibility:hidden"><span class="after"></span></div>',
      ];
      const samples = [...carriers, ...controls];
      await page.setContent(`<style>
        section {position:relative;height:48px;font:14px/24px monospace}
        section > div {width:220px;height:32px}
        section > span {position:absolute;left:30px;top:0}
        .before::before, .after::after {content:"${prefix}"}
      </style><section><div id="masked-child"><input type="password" value="${prefix}"></div>
        <span>${suffix}</span></section>${samples.map((html, index) =>
        `<section><div id="wrap-${index}"><div>${html}</div></div><span>${suffix}</span></section>`,
      ).join('')}`);
      expect(await grab('masked-child')).toMatchObject({
        ok: true, element: { redacted: true }, screenshot: { kind: 'element_crop' },
      });
      for (const [index, html] of samples.entries()) {
        expect.soft(await grab(`wrap-${index}`), html).toMatchObject(index < carriers.length ? {
          ok: true, element: { redacted: true }, screenshot: null, screenshotSuppressedReason: 'SENSITIVE_DESCENDANT_UNMASKABLE',
        } : { ok: true, element: { redacted: false }, screenshot: { kind: 'element_crop' } });
      }
    });
  });

  it('PR3A2-R2-N01: document WebSocket routing leaves the DedicatedWorker constructor native', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext();
      await context.routeWebSocket('**/*', () => {
        throw new Error('Constructor inspection must not open a socket');
      });
      const page = await context.newPage();
      await page.goto('data:text/html,<title>WebSocket routing scope</title>');
      const scope = await page.evaluate(async () => {
        const source = 'postMessage(Function.prototype.toString.call(WebSocket))';
        const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
        const worker = new Worker(url);
        try {
          const workerConstructor = await new Promise<string>((resolve, reject) => {
            worker.onmessage = (event) => resolve(event.data);
            worker.onerror = (event) => reject(new Error(event.message));
          });
          return { document: Function.prototype.toString.call(WebSocket), worker: workerConstructor };
        } finally {
          worker.terminate();
          URL.revokeObjectURL(url);
        }
      });
      expect(scope.document).not.toContain('[native code]');
      expect(scope.worker).toMatch(/^function WebSocket\(\) \{ \[native code\] \}$/);
    } finally {
      await browser.close();
    }
  });

});
