import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';

const gunzipAsync = promisify(zlib.gunzip);
const gzipAsync = promisify(zlib.gzip);

const SAFE_DRIVE_ID_RE = /^[a-zA-Z0-9_-]{10,128}$/;

function isGoogleAuthOrAccessDeniedHtml(snippet) {
  const lower = String(snippet || '').toLowerCase();
  return (
    lower.includes('accounts.google.com/v3/signin') ||
    lower.includes('accounts.google.com/servicelogin') ||
    lower.includes('accounts.google.com/signin') ||
    lower.includes('<title>sign in - google accounts</title>') ||
    lower.includes('<title>google drive - access denied</title>') ||
    lower.includes('you need access') ||
    lower.includes('ask the owner for access')
  );
}

const inFlightDriveFetches = new Map();
const driveFileGzCache = new Map();

async function fetchGoogleDriveFileBuffer(driveFileId, authHeader) {
  const cleanId = String(driveFileId || '').trim();
  if (!SAFE_DRIVE_ID_RE.test(cleanId)) return null;

  const cachedEntry = driveFileGzCache.get(cleanId);
  if (cachedEntry && Date.now() - cachedEntry.cachedAt < 30 * 60 * 1000) {
    try {
      return await gunzipAsync(cachedEntry.gz);
    } catch {
      driveFileGzCache.delete(cleanId);
    }
  }

  const existingInFlight = inFlightDriveFetches.get(cleanId);
  if (existingInFlight) {
    return existingInFlight;
  }

  const fetchPromise = (async () => {
    const candidateRequests = [];
    const effectiveAuth =
      authHeader && String(authHeader).startsWith('Bearer ') ? String(authHeader) : undefined;
    if (effectiveAuth) {
      candidateRequests.push({
        url: `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(cleanId)}?alt=media&supportsAllDrives=true&acknowledgeAbuse=true`,
        headers: { Authorization: effectiveAuth },
      });
    }
    candidateRequests.push(
      {
        url: `https://drive.usercontent.google.com/download?id=${encodeURIComponent(cleanId)}&export=download&confirm=t`,
      },
      {
        url: `https://drive.google.com/uc?export=download&confirm=t&id=${encodeURIComponent(cleanId)}`,
      },
      {
        url: `https://drive.google.com/uc?export=download&id=${encodeURIComponent(cleanId)}`,
      }
    );

    for (const reqCfg of candidateRequests) {
      try {
        const resp = await fetch(reqCfg.url, {
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36',
            ...(reqCfg.headers || {}),
          },
          redirect: 'follow',
          signal: AbortSignal.timeout(22000),
        });
        if (!resp.ok) continue;
        const arrBuf = await resp.arrayBuffer();
        const buf = Buffer.from(arrBuf);
        if (buf.byteLength < 64) continue;
        const headSnippet = buf.subarray(0, 6144).toString('utf-8');
        if (isGoogleAuthOrAccessDeniedHtml(headSnippet)) {
          continue;
        }
        if (
          headSnippet.includes('drive-download-warning') ||
          headSnippet.includes('id="download-form"') ||
          headSnippet.includes('Google Drive can&#39;t scan this file for viruses')
        ) {
          const fullFormHtml = buf.toString('utf-8');
          const params = new URLSearchParams();
          const inputRegex = /<input[^>]+type=["']hidden["'][^>]*>/gi;
          let match;
          while ((match = inputRegex.exec(fullFormHtml)) !== null) {
            const tag = match[0];
            const nameM = tag.match(/name=["']([^"']+)["']/i);
            const valM = tag.match(/value=["']([^"']*)["']/i);
            if (nameM && nameM[1]) {
              params.set(nameM[1], valM ? valM[1] : '');
            }
          }
          if (!params.has('id')) params.set('id', cleanId);
          if (!params.has('export')) params.set('export', 'download');
          if (!params.has('confirm')) params.set('confirm', 't');
          const actionMatch = fullFormHtml.match(/<form[^>]+action=["']([^"']+)["']/i);
          const baseAction =
            actionMatch && actionMatch[1] && actionMatch[1].startsWith('https://')
              ? actionMatch[1].replace(/&amp;/g, '&')
              : 'https://drive.usercontent.google.com/download';
          const confirmUrl = `${baseAction}${baseAction.includes('?') ? '&' : '?'}${params.toString()}`;
          const rawSetCookies =
            typeof resp.headers.getSetCookie === 'function'
              ? resp.headers.getSetCookie()
              : resp.headers.get('set-cookie')
                ? [resp.headers.get('set-cookie')]
                : [];
          const cookieHeader = rawSetCookies
            .map((c) => String(c || '').split(';')[0].trim())
            .filter(Boolean)
            .join('; ');
          const confirmResp = await fetch(confirmUrl, {
            headers: {
              'User-Agent':
                'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36',
              ...(cookieHeader ? { Cookie: cookieHeader } : {}),
            },
            redirect: 'follow',
            signal: AbortSignal.timeout(25000),
          });
          if (confirmResp.ok) {
            const confirmBuf = Buffer.from(await confirmResp.arrayBuffer());
            if (confirmBuf.byteLength >= 64) {
              const confirmHead = confirmBuf.subarray(0, 4096).toString('utf-8');
              if (!isGoogleAuthOrAccessDeniedHtml(confirmHead)) {
                const outConfirmBuf =
                  confirmBuf[0] === 0x1f && confirmBuf[1] === 0x8b
                    ? await gunzipAsync(confirmBuf)
                    : confirmBuf;
                if (outConfirmBuf.byteLength <= 25 * 1024 * 1024) {
                  try {
                    const gz = await gzipAsync(outConfirmBuf, { level: 1 });
                    if (driveFileGzCache.size >= 8) {
                      const oldest = driveFileGzCache.keys().next().value;
                      if (oldest) driveFileGzCache.delete(oldest);
                    }
                    driveFileGzCache.set(cleanId, {
                      gz,
                      rawLen: outConfirmBuf.byteLength,
                      cachedAt: Date.now(),
                    });
                  } catch {
                    // ignore
                  }
                }
                return outConfirmBuf;
              }
            }
          }
          continue;
        }
        const outBuf =
          buf.byteLength >= 2 && buf[0] === 0x1f && buf[1] === 0x8b
            ? await gunzipAsync(buf)
            : buf;
        if (outBuf.byteLength <= 25 * 1024 * 1024) {
          try {
            const gz = await gzipAsync(outBuf, { level: 1 });
            if (driveFileGzCache.size >= 8) {
              const oldest = driveFileGzCache.keys().next().value;
              if (oldest) driveFileGzCache.delete(oldest);
            }
            driveFileGzCache.set(cleanId, {
              gz,
              rawLen: outBuf.byteLength,
              cachedAt: Date.now(),
            });
          } catch {
            // ignore
          }
        }
        return outBuf;
      } catch {
        continue;
      }
    }
    return null;
  })();

  inFlightDriveFetches.set(cleanId, fetchPromise);
  try {
    return await fetchPromise;
  } finally {
    inFlightDriveFetches.delete(cleanId);
  }
}

function patchHtmlForPortalIframe(sourceHtml, opts) {
  const trimmed = String(sourceHtml || '').trim();
  if (!trimmed) return '';
  if (trimmed.includes('VS_CBT_HTML_BRIDGE_READY') && trimmed.includes('__vsOnHtmlAnalysisResult')) {
    return trimmed;
  }

  const tailOffset = Math.max(0, trimmed.length - 8192);
  const cleanedTail = trimmed
    .slice(tailOffset)
    .replace(/<script>\(function\(\)\{function c\(\)\{var b=a\.contentDocument[\s\S]*?<\/script>/gi, '')
    .replace(/<script[^>]*beacon\.min\.js[^>]*>[\s\S]*?<\/script>/gi, '');

  let baseHtml = (trimmed.slice(0, tailOffset) + cleanedTail)
    .replace(/<meta[^>]+http-equiv=["']?Content-Security-Policy["']?[^>]*>/gi, '')
    .replace(/<script[^>]+cdn-cgi[^>]*>[\s\S]*?<\/script>/gi, '');

  if (!/<body[\s>]/i.test(baseHtml)) {
    const escapedTitle = String(opts.title || 'VS Test').replace(/</g, '&lt;');
    baseHtml = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>${escapedTitle}</title></head><body>${baseHtml}</body></html>`;
  } else if (!/<head[\s>]/i.test(baseHtml)) {
    const htmlTagMatch = /<html[^>]*>/i.exec(baseHtml);
    if (htmlTagMatch && typeof htmlTagMatch.index === 'number') {
      const pos = htmlTagMatch.index + htmlTagMatch[0].length;
      baseHtml = `${baseHtml.slice(0, pos)}<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"></head>${baseHtml.slice(pos)}`;
    } else {
      baseHtml = `<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"></head>${baseHtml}`;
    }
  }

  const preBootSanitizerScript = `<script>
(function(){
  try {
    try { window.alert = function(){}; } catch(e) {}
    try { window.confirm = function(){ return true; }; } catch(e) {}
    try { window.open = function(){ return null; }; } catch(e) {}
    window.addEventListener('error', function(ev) {
      if (ev && ev.message && (ev.message.indexOf('Script error') !== -1 || ev.message.indexOf('ResizeObserver') !== -1)) {
        ev.preventDefault();
      }
    });
    window.addEventListener('unhandledrejection', function(ev) {
      try { ev.preventDefault(); } catch(e) {}
    });
    var TEST_ISO_ID = ${JSON.stringify(opts.testId || 'default_test')};
    var GENERIC_CBT_KEYS = {
      cbt_answers: 1,
      cbt_marked: 1,
      cbt_visited: 1,
      cbt_start: 1,
      cbt_submitted: 1,
      cbt_timePerQ: 1,
      cbt_theme: 1,
      cbt_lang: 1,
      cbt_mode: 1,
      cbt_cur: 1,
      cbt_sec: 1
    };
    var origGetItem = Storage.prototype.getItem;
    var origSetItem = Storage.prototype.setItem;
    var origRemoveItem = Storage.prototype.removeItem;
    var isIsolatedCbtKey = function(k) {
      return Boolean(k && (GENERIC_CBT_KEYS[k] || k.indexOf('neet_cbt_') === 0 || k.indexOf('_v4_state') !== -1 || k.indexOf('cbt_state') !== -1));
    };
    Storage.prototype.getItem = function(k) {
      try {
        var mapped = (this === window.localStorage && isIsolatedCbtKey(k)) ? ('vs_iso_' + TEST_ISO_ID + '_' + k) : k;
        return origGetItem.call(this, mapped);
      } catch(e) { return null; }
    };
    Storage.prototype.setItem = function(k, v) {
      try {
        var mapped = (this === window.localStorage && isIsolatedCbtKey(k)) ? ('vs_iso_' + TEST_ISO_ID + '_' + k) : k;
        return origSetItem.call(this, mapped, v);
      } catch(e) {}
    };
    Storage.prototype.removeItem = function(k) {
      try {
        var mapped = (this === window.localStorage && isIsolatedCbtKey(k)) ? ('vs_iso_' + TEST_ISO_ID + '_' + k) : k;
        return origRemoveItem.call(this, mapped);
      } catch(e) {}
    };
    var isoPrefix = 'vs_iso_' + TEST_ISO_ID + '_';
    var prevSubmitted = origGetItem.call(window.localStorage, isoPrefix + 'cbt_submitted');
    var prevStart = parseInt(origGetItem.call(window.localStorage, isoPrefix + 'cbt_start') || '0', 10);
    if (prevSubmitted === 'true' || (prevStart > 0 && (Date.now() - prevStart) > 9000 * 1000)) {
      origRemoveItem.call(window.localStorage, isoPrefix + 'cbt_submitted');
      origRemoveItem.call(window.localStorage, isoPrefix + 'cbt_start');
      origRemoveItem.call(window.localStorage, isoPrefix + 'cbt_answers');
      origRemoveItem.call(window.localStorage, isoPrefix + 'cbt_marked');
      origRemoveItem.call(window.localStorage, isoPrefix + 'cbt_visited');
      origRemoveItem.call(window.localStorage, isoPrefix + 'cbt_timePerQ');
    }
    for (var i = window.localStorage.length - 1; i >= 0; i--) {
      var key = window.localStorage.key(i);
      if (!key) continue;
      if (key.indexOf('neet_cbt_') !== -1 || key.indexOf('_v4_state') !== -1 || key.indexOf('cbt_state') !== -1) {
        try {
          var rawVal = origGetItem.call(window.localStorage, key);
          if (rawVal && rawVal.charAt(0) === '{') {
            var parsed = JSON.parse(rawVal);
            if (parsed && (parsed.submitted === true || parsed.analysisOpen === true || (typeof parsed.remainingSec === 'number' && parsed.remainingSec <= 60))) {
              origRemoveItem.call(window.localStorage, key);
            }
          }
        } catch (err) {}
      }
    }
  } catch (e) {}
})();
</script>`;

  if (!baseHtml.includes('__vsOnHtmlAnalysisResult')) {
    baseHtml = baseHtml
      .replace(
        /const\s+res\s*=\s*computeResults\s*\(([^)]*)\)\s*;/g,
        'const res = computeResults($1); try { if (typeof window.__vsOnHtmlAnalysisResult === "function") window.__vsOnHtmlAnalysisResult(res); } catch(e) {}'
      )
      .replace(
        /const\s+r\s*=\s*cR\s*\(([^)]*)\)\s*,/g,
        'const r=cR($1),__vsHook=(typeof window.__vsOnHtmlAnalysisResult==="function"?(window.__vsOnHtmlAnalysisResult(r),1):0),'
      )
      .replace(
        /buildAnalysis\s*\(\s*\)\s*;\s*showAnalysis\s*\(\s*\)\s*;/g,
        'buildAnalysis(); showAnalysis(); try { if (typeof window.__vsNotifySubmitted === "function") window.__vsNotifySubmitted(); } catch(e) {}'
      );
  }

  const headMatch = /<head[^>]*>/i.exec(baseHtml);
  if (headMatch && typeof headMatch.index === 'number') {
    const insertPos = headMatch.index + headMatch[0].length;
    baseHtml = baseHtml.slice(0, insertPos) + preBootSanitizerScript + baseHtml.slice(insertPos);
  } else {
    baseHtml = `${preBootSanitizerScript}${baseHtml}`;
  }

  const bridgeScript = `<script>
(function(){
  function fixBase64Img(val) {
    if (!val || typeof val !== 'string') return val;
    var s = val.trim();
    if (s.indexOf('data:image/') === 0 || s.indexOf('http') === 0 || (s.indexOf('/') === 0 && s.indexOf('/9j/') !== 0)) return s;
    var c = s.replace(/\\s+/g, '');
    if (c.indexOf('iVBORw0KGgo') === 0) return 'data:image/png;base64,' + c;
    if (c.indexOf('/9j/') === 0) return 'data:image/jpeg;base64,' + c;
    if (c.indexOf('UklGR') === 0) return 'data:image/webp;base64,' + c;
    if (c.indexOf('R0lGOD') === 0) return 'data:image/gif;base64,' + c;
    return val;
  }
  function ensureBackButton() {
    try {
      if (document.getElementById('vsPortalBackBtn')) return;
      var brand = document.querySelector('.brand, .exam-header, .hdr, .header, .topbar, header') || document.body;
      if (!brand) return;
      var backBtn = document.createElement('button');
      backBtn.id = 'vsPortalBackBtn';
      backBtn.type = 'button';
      backBtn.textContent = '← Home';
      backBtn.style.cssText = 'border:1px solid #b9dced;background:#ffffff;color:#145d88;border-radius:10px;padding:7px 11px;font-weight:800;font-size:12px;cursor:pointer;flex-shrink:0;margin-right:6px;z-index:2147483647;position:relative;';
      backBtn.onclick = function(e) {
        if (e && e.stopPropagation) e.stopPropagation();
        try { window.parent.postMessage({ type: 'VS_CBT_HTML_EXIT' }, '*'); } catch(err) {}
      };
      if (brand === document.body) {
        backBtn.style.position = 'fixed';
        backBtn.style.top = '10px';
        backBtn.style.left = '10px';
        document.body.appendChild(backBtn);
      } else {
        brand.insertBefore(backBtn, brand.firstChild);
      }
    } catch(e) {}
  }
  function signalReady() {
    ensureBackButton();
    try { window.parent.postMessage({ type: 'VS_CBT_HTML_BRIDGE_READY' }, '*'); } catch(e) {}
  }
  try {
    if (typeof DATA !== 'undefined' && Array.isArray(DATA)) {
      DATA.forEach(function(it){
        if (it && it.hi) it.hi = fixBase64Img(it.hi);
        if (it && it.en) it.en = fixBase64Img(it.en);
        if (it && it.hiImg) it.hiImg = fixBase64Img(it.hiImg);
        if (it && it.enImg) it.enImg = fixBase64Img(it.enImg);
      });
    }
    if (typeof PAGES !== 'undefined' && Array.isArray(PAGES)) {
      for (var p = 0; p < PAGES.length; p++) {
        PAGES[p] = fixBase64Img(PAGES[p]);
      }
    }
    if (typeof render === 'function') {
      try { render(); } catch(e) {}
    }
    signalReady();
    document.addEventListener('DOMContentLoaded', signalReady);
    window.addEventListener('load', signalReady);

    var lastShareStats = null;
    function injectHtmlShareButton(stats) {
      if (stats) lastShareStats = stats;
      setTimeout(function() {
        var topBtns = document.querySelector('.analysis-top-btns, .analysis-header, .analysis-head');
        if (topBtns) {
          if (!document.getElementById('vsShareResultBtn')) {
            var shareBtn = document.createElement('button');
            shareBtn.id = 'vsShareResultBtn';
            shareBtn.type = 'button';
            shareBtn.className = 'btn';
            shareBtn.innerHTML = '📤 Share Scorecard';
            shareBtn.style.cssText = 'background:linear-gradient(135deg,#059669,#0284c7);color:#ffffff;border:none;font-weight:900;padding:8px 14px;border-radius:10px;cursor:pointer;box-shadow:0 4px 12px rgba(2,132,199,0.28);margin-right:6px;';
            shareBtn.onclick = function(e) {
              if (e && e.stopPropagation) e.stopPropagation();
              window.parent.postMessage({ type: 'VS_CBT_HTML_SHARE', stats: lastShareStats }, '*');
            };
            topBtns.insertBefore(shareBtn, topBtns.firstChild);
          }
          if (!document.getElementById('vsDownloadPdfBtn')) {
            var pdfBtn = document.createElement('button');
            pdfBtn.id = 'vsDownloadPdfBtn';
            pdfBtn.type = 'button';
            pdfBtn.className = 'btn';
            pdfBtn.innerHTML = '📥 Download Question PDF (VS)';
            pdfBtn.style.cssText = 'background:linear-gradient(135deg,#4f46e5,#0284c7);color:#ffffff;border:none;font-weight:900;padding:8px 14px;border-radius:10px;cursor:pointer;box-shadow:0 4px 12px rgba(79,70,229,0.32);margin-right:6px;';
            pdfBtn.onclick = function(e) {
              if (e && e.stopPropagation) e.stopPropagation();
              window.parent.postMessage({ type: 'VS_CBT_HTML_DOWNLOAD_PDF', stats: lastShareStats }, '*');
            };
            topBtns.insertBefore(pdfBtn, topBtns.firstChild);
          }
        }
      }, 60);
    }

    var posted = false;
    window.__vsOnHtmlAnalysisResult = function(res) {
      try {
        if (!res || typeof res !== 'object' || res.isPractice === true) return;
        var items = Array.isArray(res.items) ? res.items : [];
        var zeroIndexedAnswers = {};
        var extractedMistakes = [];
        for (var i = 0; i < items.length; i++) {
          var it = items[i];
          if (!it) continue;
          var qIdx = (typeof it.qNum === 'number' && it.qNum >= 1) ? it.qNum - 1 : i;
          if (it.userAns !== undefined && it.userAns !== null && String(it.userAns) !== '') {
            zeroIndexedAnswers[qIdx] = String(it.userAns);
          }
          var isWrong = it.status === 'incorrect';
          var isMarked = Boolean(it.marked);
          if (isWrong || isMarked) {
            extractedMistakes.push({
              qNum: it.qNum || (i + 1),
              subject: it.subject || '',
              userAns: it.userAns ? String(it.userAns) : '',
              corrAns: it.corrAns ? String(it.corrAns) : '1',
              reason: (isWrong && isMarked) ? 'both' : (isWrong ? 'wrong' : 'bookmarked'),
              enImg: fixBase64Img(it.enImg || ''),
              hiImg: fixBase64Img(it.hiImg || ''),
              seImg: fixBase64Img(it.seImg || ''),
              shImg: fixBase64Img(it.shImg || ''),
              expEn: it.expEn || '',
              ref: it.ref || ''
            });
          }
        }
        var summaryStats = {
          score: Number(res.obtained || 0),
          maxMarks: Number(res.maxMarks || (items.length * 4) || 360),
          correctCount: Number(res.correct || 0),
          wrongCount: Number(res.incorrect || 0),
          unattemptedCount: Number(res.unattempted || 0),
          accuracy: Math.round(Number(res.accuracy || 0)),
          totalTimeSpent: Math.max(1, Math.round(Number(res.timeTaken || 60)))
        };
        injectHtmlShareButton(summaryStats);
        if (extractedMistakes.length > 0) {
          window.parent.postMessage({ type: 'VS_CBT_HTML_MISTAKES', extractedMistakes: extractedMistakes }, '*');
        }
        if (!posted) {
          posted = true;
          window.parent.postMessage({
            type: 'VS_CBT_HTML_SUBMIT',
            score: summaryStats.score,
            maxMarks: summaryStats.maxMarks,
            correctCount: summaryStats.correctCount,
            wrongCount: summaryStats.wrongCount,
            unattemptedCount: summaryStats.unattemptedCount,
            accuracy: summaryStats.accuracy,
            timeTakenSeconds: summaryStats.totalTimeSpent,
            answers: zeroIndexedAnswers,
            extractedMistakes: extractedMistakes
          }, '*');
        }
      } catch (err) {}
    };

    function notifyParentSubmitted() {
      if (posted) return;
      posted = true;
      try {
        var isAiatsTemplate = (typeof state !== 'undefined' && state && state.answers && typeof questions !== 'undefined' && Array.isArray(questions));
        var ansMap = isAiatsTemplate
          ? state.answers
          : (typeof A !== 'undefined' && A)
            ? A
            : (typeof userAnswers !== 'undefined' && userAnswers)
              ? userAnswers
              : (typeof answers !== 'undefined' && answers ? answers : {});
        var qArr = isAiatsTemplate
          ? questions
          : (typeof DATA !== 'undefined' && Array.isArray(DATA))
            ? DATA
            : (typeof QUESTIONS !== 'undefined' && Array.isArray(QUESTIONS) ? QUESTIONS : null);
        var totalQ = (typeof N !== 'undefined' && N) ? N : (qArr ? qArr.length : ${opts.totalQuestions || 90});
        var maxM = (typeof MAX !== 'undefined' && MAX) ? MAX : totalQ * 4;
        var dur = (typeof DURATION !== 'undefined' && DURATION) ? DURATION : ${opts.durationSeconds || 5400};
        var rem = (typeof sec !== 'undefined' && typeof sec === 'number')
          ? sec
          : (typeof remaining !== 'undefined' && typeof remaining === 'number' ? remaining : 0);
        var spent = Math.max(1, dur - rem);
        var correct = 0, wrong = 0, blank = 0;
        var zeroIndexedAnswers = {};
        var extractedMistakes = [];
        for (var i = 0; i < totalQ; i++) {
          var qObj = qArr && qArr[i] ? qArr[i] : null;
          var picked = isAiatsTemplate
            ? (ansMap[i] !== undefined ? Number(ansMap[i]) + 1 : undefined)
            : (ansMap[i + 1] !== undefined ? ansMap[i + 1] : ansMap[i]);
          var rightAns = null;
          if (isAiatsTemplate && qObj && qObj.correct !== undefined) {
            rightAns = Number(qObj.correct) + 1;
          } else if (qObj && qObj.ans !== undefined) {
            rightAns = Array.isArray(qObj.ans) ? qObj.ans[0] : qObj.ans;
          } else if (typeof ANS !== 'undefined' && Array.isArray(ANS) && ANS[i] !== undefined) {
            rightAns = ANS[i];
          } else if (qObj) {
            rightAns = qObj.correctAnswer || qObj.correctOption || qObj.answer;
          }
          if (picked !== undefined && picked !== null && String(picked) !== '') {
            zeroIndexedAnswers[i] = String(picked);
            if (rightAns !== null && rightAns !== undefined) {
              if (String(picked) === String(rightAns)) {
                correct++;
              } else {
                wrong++;
                extractedMistakes.push({
                  qNum: i + 1,
                  subject: (qObj && (qObj.subject || qObj.sub || qObj.sec)) || '',
                  userAns: String(picked),
                  corrAns: String(rightAns),
                  reason: 'wrong',
                  enImg: fixBase64Img((qObj && (qObj.enImg || qObj.en || qObj.img)) || ''),
                  hiImg: fixBase64Img((qObj && (qObj.hiImg || qObj.hi)) || ''),
                  seImg: fixBase64Img((qObj && (qObj.seImg || qObj.solEn)) || ''),
                  shImg: fixBase64Img((qObj && (qObj.shImg || qObj.solHi)) || ''),
                  expEn: (qObj && (qObj.expEn || qObj.explanation || qObj.sol || '')) || ''
                });
              }
            } else {
              correct++;
            }
          } else {
            blank++;
          }
        }
        var score = correct * 4 - wrong;
        var attempted = correct + wrong;
        var acc = attempted > 0 ? Math.round((correct / attempted) * 100) : 0;
        injectHtmlShareButton({
          score: score,
          maxMarks: maxM,
          correctCount: correct,
          wrongCount: wrong,
          unattemptedCount: blank,
          accuracy: acc,
          totalTimeSpent: spent
        });
        window.parent.postMessage({
          type: 'VS_CBT_HTML_SUBMIT',
          score: score,
          maxMarks: maxM,
          correctCount: correct,
          wrongCount: wrong,
          unattemptedCount: blank,
          accuracy: acc,
          timeTakenSeconds: spent,
          answers: zeroIndexedAnswers,
          extractedMistakes: extractedMistakes
        }, '*');
      } catch (err) {}
    }
    window.__vsNotifySubmitted = notifyParentSubmitted;

    function postHtmlProgressSnapshot() {
      if (posted) return;
      try {
        var isAiats = (typeof state !== 'undefined' && state && state.answers);
        var ansMap = isAiats ? state.answers : ((typeof A !== 'undefined' && A) ? A : (typeof userAnswers !== 'undefined' && userAnswers ? userAnswers : {}));
        var totalQ = (typeof N !== 'undefined' && N) ? N : ${opts.totalQuestions || 90};
        var rem = (typeof sec !== 'undefined' && typeof sec === 'number') ? sec : (typeof remaining === 'number' ? remaining : ${opts.durationSeconds || 5400});
        var activeCur = (typeof cur === 'number') ? cur : 0;
        var zeroIndexed = {};
        for (var i = 0; i < totalQ; i++) {
          var picked = isAiats ? (ansMap[i] !== undefined ? Number(ansMap[i]) + 1 : undefined) : (ansMap[i + 1] !== undefined ? ansMap[i + 1] : ansMap[i]);
          if (picked !== undefined && picked !== null && String(picked) !== '') {
            zeroIndexed[i] = String(picked);
          }
        }
        window.parent.postMessage({
          type: 'VS_CBT_HTML_PROGRESS',
          answers: zeroIndexed,
          remainingSeconds: rem,
          currentIdx: activeCur
        }, '*');
      } catch (e) {}
    }
    setInterval(postHtmlProgressSnapshot, 4000);
    document.addEventListener('click', function() {
      setTimeout(postHtmlProgressSnapshot, 120);
    });

    ['result', 'submit', 'doSubmit', 'buildAnalysis', 'showAnalysis', 'submitExam', 'finishExam', 'showResult', 'calculateScore', 'submitTest'].forEach(function(fnName) {
      if (typeof window[fnName] === 'function') {
        var origFn = window[fnName];
        window[fnName] = function() {
          var r = origFn.apply(this, arguments);
          if (fnName !== 'submit') {
            notifyParentSubmitted();
          }
          return r;
        };
      }
    });
    if (typeof window.oAD === 'function' && typeof window.cR === 'function') {
      var origOad = window.oAD;
      window.oAD = function(src) {
        var ret = origOad.apply(this, arguments);
        try {
          var computed = window.cR(src || (typeof S !== 'undefined' && S && S.analysisSource) || 'test');
          if (computed && !computed.isPractice && typeof window.__vsOnHtmlAnalysisResult === 'function') {
            window.__vsOnHtmlAnalysisResult(computed);
          }
        } catch (err) {}
        return ret;
      };
    }
  } catch (e) {}
})();
</script>`;

  const lastBodyCloseIdx = baseHtml.toLowerCase().lastIndexOf('</body>');
  if (lastBodyCloseIdx !== -1) {
    return `${baseHtml.slice(0, lastBodyCloseIdx)}${bridgeScript}${baseHtml.slice(lastBodyCloseIdx)}`;
  }
  return `${baseHtml}${bridgeScript}`;
}

let cachedBootstrapStore = null;

function loadBootstrapStore() {
  if (cachedBootstrapStore) return cachedBootstrapStore;
  const candidatePaths = [
    path.join(process.cwd(), 'public', 'static-store', 'bootstrap.json'),
    path.join(process.cwd(), 'dist', 'static-store', 'bootstrap.json'),
    path.join(process.cwd(), 'data', 'portal_store.json'),
  ];
  for (const p of candidatePaths) {
    try {
      if (fs.existsSync(p)) {
        const raw = fs.readFileSync(p, 'utf-8');
        const parsed = JSON.parse(raw);
        if (parsed && (Array.isArray(parsed.tests) || Array.isArray(parsed.folders))) {
          cachedBootstrapStore = parsed;
          return parsed;
        }
      }
    } catch {
      // ignore
    }
  }
  return { tests: [], folders: [] };
}

function buildGeneratedSyllabusPdfBuffer(targetTest, folderObj, allTests) {
  const toAscii = (str) =>
    String(str || '')
      .replace(/[^\x20-\x7E]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const wrapText = (text, maxCols = 78) => {
    const words = text.split(' ').filter(Boolean);
    const lines = [];
    let current = '';
    for (const w of words) {
      if ((current + ' ' + w).trim().length > maxCols) {
        if (current) lines.push(current);
        current = w.slice(0, maxCols);
      } else {
        current = (current + ' ' + w).trim();
      }
    }
    if (current) lines.push(current);
    return lines.length > 0 ? lines : ['Complete NEET UG Syllabus'];
  };

  const escapePdf = (s) =>
    s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

  const folderName =
    toAscii(folderObj?.name || targetTest?.folderName) || 'Vs Tests Official Series';
  const testTitle = toAscii(targetTest?.title || folderObj?.name) || 'VS_Test';
  const subjectName = toAscii(targetTest?.subject) || 'Physics, Chemistry & Biology (NEET UG)';
  const chapterRaw = toAscii(targetTest?.chapter) || 'Complete NCERT Syllabus';
  const totalQs = Number(targetTest?.totalQuestions) || 90;
  const maxMarks = Number(targetTest?.maxMarks) || totalQs * 4;
  const durationMins = Number(targetTest?.durationMinutes) || 90;
  const cMarks = Number(targetTest?.correctMarks) || 4;
  const nMarks = Number(targetTest?.negativeMarks) || 1;

  const folderId = String(folderObj?.id || targetTest?.folderId || '');
  const folderTests = folderId
    ? (allTests || []).filter((t) => String(t.folderId || '') === folderId && !t.isPdfOnly)
    : targetTest
      ? [targetTest]
      : [];

  const ops = [];
  ops.push('0.01 0.52 0.78 rg');
  ops.push('36 742 523 64 re f');
  ops.push('1 1 1 rg');
  ops.push('BT /F2 16 Tf 50 780 Td (VS TESTS - OFFICIAL TEST SYLLABUS & SCHEDULE) Tj ET');
  ops.push(`BT /F1 11 Tf 50 758 Td (Folder / Series: ${escapePdf(folderName)}) Tj ET`);

  ops.push('0.94 0.97 1.0 rg');
  ops.push('36 632 523 98 re f');
  ops.push('0.05 0.15 0.30 rg');
  ops.push(`BT /F2 13 Tf 48 708 Td (Test Name: ${escapePdf(testTitle)}) Tj ET`);
  ops.push(`BT /F1 10 Tf 48 690 Td (Subject: ${escapePdf(subjectName)}) Tj ET`);
  ops.push(
    `BT /F2 10 Tf 48 672 Td (Exam Pattern: ${totalQs} Questions | Max Marks: ${maxMarks} | Time: ${durationMins} Mins | Marking: +${cMarks} / -${nMarks}) Tj ET`
  );

  const syllabusLines = wrapText(`Syllabus & Chapters: ${chapterRaw}`, 82);
  let yPos = 654;
  for (const line of syllabusLines.slice(0, 2)) {
    ops.push(`BT /F1 10 Tf 48 ${yPos} Td (${escapePdf(line)}) Tj ET`);
    yPos -= 14;
  }

  ops.push('0.02 0.35 0.60 rg');
  ops.push('36 596 523 24 re f');
  ops.push('1 1 1 rg');
  ops.push(
    `BT /F2 11 Tf 48 604 Td (ALL TESTS & SYLLABUS IN FOLDER: ${escapePdf(folderName.toUpperCase())}) Tj ET`
  );

  let rowY = 576;
  const maxList = folderTests.slice(0, 18);
  for (let i = 0; i < maxList.length; i++) {
    if (rowY < 60) break;
    const item = maxList[i];
    const itemTitle = toAscii(item.title) || `Test ${i + 1}`;
    const itemChapter = toAscii(item.chapter) || 'Complete Syllabus';
    const itemQs = Number(item.totalQuestions) || 90;
    const itemMarks = Number(item.maxMarks) || itemQs * 4;

    if (i % 2 === 0) {
      ops.push('0.96 0.98 1.0 rg');
      ops.push(`36 ${rowY - 18} 523 28 re f`);
    }
    ops.push('0.05 0.12 0.24 rg');
    ops.push(
      `BT /F2 10 Tf 44 ${rowY - 2} Td (${i + 1}. ${escapePdf(itemTitle.slice(0, 52))}  [${itemQs} Qs | ${itemMarks} Marks]) Tj ET`
    );
    ops.push('0.20 0.30 0.45 rg');
    ops.push(
      `BT /F1 9 Tf 56 ${rowY - 14} Td (Syllabus: ${escapePdf(itemChapter.slice(0, 82))}) Tj ET`
    );
    rowY -= 30;
  }

  ops.push('0.35 0.45 0.55 rg');
  ops.push(
    'BT /F1 9 Tf 48 34 Td (Generated by Vs Tests - NEET UG & Paramedical Bilingual CBT Portal) Tj ET'
  );

  const contentStream = ops.join('\n');
  const streamByteLen = Buffer.byteLength(contentStream, 'utf-8');

  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n',
    `6 0 obj\n<< /Length ${streamByteLen} >>\nstream\n${contentStream}\nendstream\nendobj\n`,
  ];

  let pdfBody = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdfBody, 'utf-8'));
    pdfBody += obj;
  }
  const xrefOffset = Buffer.byteLength(pdfBody, 'utf-8');
  pdfBody += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdfBody += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdfBody += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Buffer.from(pdfBody, 'utf-8');
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }

  const query = req.query || {};
  const rawTestId = String(query.testId || '').trim();
  const safeTestId = rawTestId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const rawPdfId = String(query.pdfId || '').trim();
  const safePdfId = rawPdfId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const explicitDriveFileId = String(query.driveFileId || '').trim();
  const explicitDrivePdfFileId = String(query.drivePdfFileId || '').trim();
  const isPdfRequest =
    query.type === 'pdf' ||
    Boolean(safePdfId) ||
    Boolean(explicitDrivePdfFileId && !explicitDriveFileId);

  const store = loadBootstrapStore();
  const tests = Array.isArray(store?.tests) ? store.tests : [];
  const folders = Array.isArray(store?.folders) ? store.folders : [];

  if (isPdfRequest) {
    let targetTest = safeTestId
      ? tests.find((t) => String(t.id || '').replace(/[^a-zA-Z0-9_-]/g, '_') === safeTestId)
      : undefined;
    let targetFolder = undefined;

    if (!targetTest && safePdfId) {
      targetTest = tests.find(
        (t) =>
          String(t.attachmentPdfId || '').replace(/[^a-zA-Z0-9_-]/g, '_') === safePdfId ||
          String(t.id || '').replace(/[^a-zA-Z0-9_-]/g, '_') === safePdfId
      );
      targetFolder = folders.find(
        (f) =>
          String(f.attachmentPdfId || '').replace(/[^a-zA-Z0-9_-]/g, '_') === safePdfId ||
          String(f.id || '').replace(/[^a-zA-Z0-9_-]/g, '_') === safePdfId
      );
    }

    if (targetTest && !targetFolder && targetTest.folderId) {
      targetFolder = folders.find((f) => String(f.id || '') === String(targetTest.folderId));
    }

    const folderId = String(targetFolder?.id || targetTest?.folderId || '');
    const siblingWithDrivePdf = folderId
      ? tests.find(
          (t) =>
            String(t.folderId || '') === folderId &&
            typeof t.drivePdfFileId === 'string' &&
            SAFE_DRIVE_ID_RE.test(t.drivePdfFileId.trim())
        )
      : undefined;

    const resolvedDrivePdfId =
      (SAFE_DRIVE_ID_RE.test(explicitDrivePdfFileId) ? explicitDrivePdfFileId : '') ||
      (SAFE_DRIVE_ID_RE.test(explicitDriveFileId) ? explicitDriveFileId : '') ||
      (typeof targetFolder?.drivePdfFileId === 'string' &&
      SAFE_DRIVE_ID_RE.test(targetFolder.drivePdfFileId.trim())
        ? targetFolder.drivePdfFileId.trim()
        : '') ||
      (typeof targetTest?.drivePdfFileId === 'string' &&
      SAFE_DRIVE_ID_RE.test(targetTest.drivePdfFileId.trim())
        ? targetTest.drivePdfFileId.trim()
        : '') ||
      (typeof siblingWithDrivePdf?.drivePdfFileId === 'string'
        ? siblingWithDrivePdf.drivePdfFileId.trim()
        : '');

    const isDownload = query.download === '1' || query.download === 'true';
    const rawFileName = String(
      targetTest?.attachmentPdfName ||
        targetFolder?.attachmentPdfName ||
        targetTest?.title ||
        targetFolder?.name ||
        safePdfId ||
        safeTestId ||
        'Syllabus.pdf'
    );
    const cleanFileName = rawFileName.toLowerCase().endsWith('.pdf')
      ? rawFileName
      : `${rawFileName}.pdf`;
    const asciiFileName =
      cleanFileName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_') || 'Syllabus.pdf';

    if (resolvedDrivePdfId) {
      if (req.method === 'HEAD') {
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400');
        res.status(200).end();
        return;
      }
      const pdfBuf = await fetchGoogleDriveFileBuffer(
        resolvedDrivePdfId,
        req.headers?.authorization
      );
      if (pdfBuf && pdfBuf.byteLength > 64) {
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800');
        res.setHeader(
          'Content-Disposition',
          `${isDownload ? 'attachment' : 'inline'}; filename="${asciiFileName}"; filename*=UTF-8''${encodeURIComponent(cleanFileName)}`
        );
        res.status(200).send(pdfBuf);
        return;
      }
    }

    // Check if static PDF file exists in public/static-store/pdfs or dist/static-store/pdfs
    const candidatePdfIds = [
      safePdfId,
      String(targetTest?.attachmentPdfId || '').replace(/[^a-zA-Z0-9_-]/g, '_'),
      String(targetFolder?.attachmentPdfId || '').replace(/[^a-zA-Z0-9_-]/g, '_'),
    ].filter(Boolean);

    for (const cid of candidatePdfIds) {
      const staticPaths = [
        path.join(process.cwd(), 'public', 'static-store', 'pdfs', `${cid}.pdf`),
        path.join(process.cwd(), 'dist', 'static-store', 'pdfs', `${cid}.pdf`),
        path.join(process.cwd(), 'data', 'pdfs', `${cid}.pdf`),
      ];
      for (const sp of staticPaths) {
        if (fs.existsSync(sp)) {
          const buf = fs.readFileSync(sp);
          res.setHeader('Content-Type', 'application/pdf');
          res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400');
          res.setHeader(
            'Content-Disposition',
            `${isDownload ? 'attachment' : 'inline'}; filename="${asciiFileName}"`
          );
          res.status(200).send(buf);
          return;
        }
      }
    }

    // Fallback to clean generated Syllabus PDF so syllabus button never 404s
    const generatedPdf = buildGeneratedSyllabusPdfBuffer(targetTest, targetFolder, tests);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Cache-Control', 'public, max-age=600');
    res.setHeader(
      'Content-Disposition',
      `${isDownload ? 'attachment' : 'inline'}; filename="${asciiFileName}"`
    );
    res.status(200).send(generatedPdf);
    return;
  }

  // HTML Test Paper Request
  const targetTest = safeTestId
    ? tests.find((t) => String(t.id || '').replace(/[^a-zA-Z0-9_-]/g, '_') === safeTestId)
    : explicitDriveFileId
      ? tests.find((t) => String(t.driveFileId || '').trim() === explicitDriveFileId)
      : undefined;

  const resolvedDriveFileId =
    (SAFE_DRIVE_ID_RE.test(explicitDriveFileId) ? explicitDriveFileId : '') ||
    (typeof targetTest?.driveFileId === 'string' &&
    SAFE_DRIVE_ID_RE.test(targetTest.driveFileId.trim())
      ? targetTest.driveFileId.trim()
      : '');

  const effectiveTestId = safeTestId || String(targetTest?.id || resolvedDriveFileId || 'test');
  const title = String(query.title || targetTest?.title || 'VS CBT Test');
  const totalQuestions = Number(query.totalQuestions || targetTest?.totalQuestions) || 90;
  const rawDurationMins = Number(query.durationMinutes || targetTest?.durationMinutes) || 90;
  const durationSeconds =
    (rawDurationMins <= 6 ? rawDurationMins * 60 : Math.max(60, rawDurationMins)) * 60;

  // 1. Check if pre-built static HTML paper exists on disk
  if (safeTestId) {
    const localHtmlPaths = [
      path.join(process.cwd(), 'public', 'static-store', 'paper', `${safeTestId}.html`),
      path.join(process.cwd(), 'dist', 'static-store', 'paper', `${safeTestId}.html`),
    ];
    for (const lp of localHtmlPaths) {
      try {
        if (fs.existsSync(lp) && fs.statSync(lp).size > 256) {
          if (req.method === 'HEAD') {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400');
            res.status(200).end();
            return;
          }
          const rawHtml = fs.readFileSync(lp, 'utf-8');
          const patched = patchHtmlForPortalIframe(rawHtml, {
            testId: effectiveTestId,
            title,
            totalQuestions,
            durationSeconds,
          });
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.setHeader(
            'Cache-Control',
            'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800'
          );
          res.status(200).send(patched);
          return;
        }
      } catch {
        // continue to Google Drive fetch
      }
    }
  }

  // 2. Fetch from Google Drive if driveFileId is available
  if (resolvedDriveFileId) {
    if (req.method === 'HEAD') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400');
      res.status(200).end();
      return;
    }

    const driveBuf = await fetchGoogleDriveFileBuffer(
      resolvedDriveFileId,
      req.headers?.authorization
    );
    if (driveBuf && driveBuf.byteLength > 64) {
      let rawHtmlStr = driveBuf.toString('utf-8');
      if (rawHtmlStr.trim().startsWith('{')) {
        try {
          const parsedJson = JSON.parse(rawHtmlStr);
          if (typeof parsedJson.rawHtml === 'string' && parsedJson.rawHtml.trim().length > 64) {
            rawHtmlStr = parsedJson.rawHtml;
          }
        } catch {
          // keep rawHtmlStr
        }
      }

      const patchedHtml = patchHtmlForPortalIframe(rawHtmlStr, {
        testId: effectiveTestId,
        title,
        totalQuestions,
        durationSeconds,
      });

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader(
        'Cache-Control',
        'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800'
      );

      const acceptEncoding = String(req.headers?.['accept-encoding'] || '');
      if (acceptEncoding.includes('gzip') && Buffer.byteLength(patchedHtml, 'utf-8') > 8192) {
        try {
          const gz = await gzipAsync(Buffer.from(patchedHtml, 'utf-8'), { level: 1 });
          res.setHeader('Content-Encoding', 'gzip');
          res.setHeader('Vary', 'Accept-Encoding');
          res.status(200).send(gz);
          return;
        } catch {
          // fall back to uncompressed
        }
      }

      res.status(200).send(patchedHtml);
      return;
    }
  }

  res.status(404).send('Test paper not found');
}
