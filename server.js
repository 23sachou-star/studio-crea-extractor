#!/usr/bin/env node

// ─── Auto-install dependencies if missing ────────────────────────────────────
const { execSync } = require('child_process');
const fs   = require('fs');
const path = require('path');
const ROOT = __dirname;

try { require.resolve('express'); }
catch {
  console.log('\n  ⏳ Installation des dépendances…');
  execSync('npm install --production', { cwd: ROOT, stdio: 'inherit' });
  console.log('  ✓ Dépendances installées\n');
}

const express = require('express');
const http    = require('http');
const https   = require('https');
const zlib    = require('zlib');
const { URL } = require('url');
const os      = require('os');
const { spawn } = require('child_process');
let ffmpegPath;
try { ffmpegPath = require('ffmpeg-static'); } catch { ffmpegPath = null; }

const app  = express();
const PORT = process.env.PORT || 3333;

app.use(express.static(ROOT));
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ─── Core fetch ───────────────────────────────────────────────────────────────
function fetchRaw(targetUrl, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 10) return reject(new Error('Too many redirects'));
    let parsed;
    try { parsed = new URL(targetUrl); } catch(e) { return reject(e); }

    const isHttps   = parsed.protocol === 'https:';
    const transport = isHttps ? https : http;

    const options = {
      hostname: parsed.hostname,
      port    : parsed.port || (isHttps ? 443 : 80),
      path    : parsed.pathname + parsed.search,
      method  : 'GET',
      timeout : 22000,
      headers : {
        'User-Agent'               : 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept'                   : 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/svg+xml,*/*;q=0.8',
        'Accept-Language'          : 'en-US,en;q=0.9,fr;q=0.8',
        'Accept-Encoding'          : 'gzip, deflate, br',
        'Cache-Control'            : 'no-cache',
        'Pragma'                   : 'no-cache',
        'Upgrade-Insecure-Requests': '1',
        'Sec-Fetch-Dest'           : 'document',
        'Sec-Fetch-Mode'           : 'navigate',
        'Sec-Fetch-Site'           : 'none',
        'Sec-CH-UA'                : '"Chromium";v="124", "Google Chrome";v="124"',
        'Sec-CH-UA-Mobile'         : '?0',
        'Sec-CH-UA-Platform'       : '"macOS"',
        'DNT'                      : '1',
        'Connection'               : 'keep-alive',
      },
    };

    const req = transport.request(options, (res) => {
      if ([301,302,303,307,308].includes(res.statusCode) && res.headers.location) {
        try {
          const next = new URL(res.headers.location, targetUrl).href;
          res.resume();
          return resolve(fetchRaw(next, redirects + 1));
        } catch { /* fall through */ }
      }
      const enc = res.headers['content-encoding'] || '';
      let stream = res;
      if (enc.includes('br'))          stream = res.pipe(zlib.createBrotliDecompress());
      else if (enc.includes('gzip'))   stream = res.pipe(zlib.createGunzip());
      else if (enc.includes('deflate')) stream = res.pipe(zlib.createInflate());

      const chunks = [];
      stream.on('data', c => chunks.push(c));
      stream.on('end', () => resolve({
        status  : res.statusCode,
        headers : res.headers,
        buffer  : Buffer.concat(chunks),
        body    : Buffer.concat(chunks).toString('utf-8'),
        url     : targetUrl,
      }));
      stream.on('error', reject);
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
    req.on('error', reject);
    req.end();
  });
}

// ─── /health — heartbeat ─────────────────────────────────────────────────────
app.get('/health', (req, res) => res.json({ ok: true }));

// ─── /download — streaming binary download (videos, fonts, etc.) ─────────────
app.get('/download', (req, res) => {
  const target = req.query.url;
  const fname  = req.query.name || 'file';
  if (!target) return res.status(400).json({ error: 'Missing url' });

  const doFetch = (targetUrl, redirects = 0) => {
    if (redirects > 10) { res.status(502).json({ error: 'Too many redirects' }); return; }
    let parsed;
    try { parsed = new URL(targetUrl); } catch(e) { res.status(400).json({ error: 'Bad URL' }); return; }

    const isHttps   = parsed.protocol === 'https:';
    const transport = isHttps ? https : http;

    const options = {
      hostname: parsed.hostname,
      port    : parsed.port || (isHttps ? 443 : 80),
      path    : parsed.pathname + parsed.search,
      method  : 'GET',
      timeout : 120000,
      headers : {
        'User-Agent' : 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept'     : '*/*',
        'Connection' : 'keep-alive',
      },
    };

    const upstream = transport.request(options, (upRes) => {
      if ([301,302,303,307,308].includes(upRes.statusCode) && upRes.headers.location) {
        upRes.resume();
        try { return doFetch(new URL(upRes.headers.location, targetUrl).href, redirects + 1); }
        catch { /* fall through */ }
      }
      const ct = upRes.headers['content-type'] || 'application/octet-stream';
      const cl = upRes.headers['content-length'];
      res.set('Content-Type', ct);
      res.set('Content-Disposition', `attachment; filename="${encodeURIComponent(fname)}"`);
      if (cl) res.set('Content-Length', cl);
      // Stream directly — no decompression, no buffering
      upRes.pipe(res);
    });
    upstream.on('timeout', () => { upstream.destroy(); if (!res.headersSent) res.status(504).json({ error: 'Timeout' }); });
    upstream.on('error', (err) => { if (!res.headersSent) res.status(502).json({ error: err.message }); });
    upstream.end();
  };
  doFetch(target);
});

// ─── /convert — download + convert any video to MP4 ──────────────────────────
app.get('/convert', async (req, res) => {
  const target = req.query.url;
  const fname  = (req.query.name || 'video').replace(/\.[^.]+$/, '') + '.mp4';
  if (!target) return res.status(400).json({ error: 'Missing url' });

  // If ffmpeg not available, fallback to direct download
  if (!ffmpegPath) {
    console.log('[convert] ffmpeg not available, fallback to direct stream');
    return res.redirect(`/download?url=${encodeURIComponent(target)}&name=${encodeURIComponent(fname)}`);
  }

  const tmpIn  = path.join(os.tmpdir(), `sce_in_${Date.now()}_${Math.random().toString(36).slice(2)}`);
  const tmpOut = path.join(os.tmpdir(), `sce_out_${Date.now()}_${Math.random().toString(36).slice(2)}.mp4`);

  try {
    // Step 1: Download source video
    console.log('[convert] Downloading:', target.substring(0, 80));
    const data = await fetchRaw(target);
    fs.writeFileSync(tmpIn, data.buffer);
    console.log('[convert] Downloaded:', (data.buffer.length / 1024 / 1024).toFixed(1), 'MB');

    // Check if already valid MP4
    const ct = data.headers['content-type'] || '';
    const isMP4 = ct.includes('video/mp4') || target.toLowerCase().includes('.mp4');

    if (isMP4) {
      // Already MP4 — serve directly, no conversion needed
      res.set('Content-Type', 'video/mp4');
      res.set('Content-Disposition', `attachment; filename="${encodeURIComponent(fname)}"`);
      res.set('Content-Length', data.buffer.length);
      fs.unlinkSync(tmpIn);
      return res.send(data.buffer);
    }

    // Step 2: Convert to MP4 with ffmpeg
    console.log('[convert] Converting to MP4…');
    await new Promise((resolve, reject) => {
      const ff = spawn(ffmpegPath, [
        '-i', tmpIn,
        '-c:v', 'libx264', '-preset', 'fast', '-crf', '23',
        '-c:a', 'aac', '-b:a', '128k',
        '-movflags', '+faststart',
        '-y', tmpOut
      ]);
      let stderr = '';
      ff.stderr.on('data', d => stderr += d.toString());
      ff.on('close', code => {
        if (code === 0) resolve();
        else reject(new Error('ffmpeg exit ' + code + ': ' + stderr.slice(-200)));
      });
      ff.on('error', reject);
    });

    // Step 3: Stream result
    const stat = fs.statSync(tmpOut);
    console.log('[convert] Done:', (stat.size / 1024 / 1024).toFixed(1), 'MB');
    res.set('Content-Type', 'video/mp4');
    res.set('Content-Disposition', `attachment; filename="${encodeURIComponent(fname)}"`);
    res.set('Content-Length', stat.size);
    const stream = fs.createReadStream(tmpOut);
    stream.pipe(res);
    stream.on('end', () => { try { fs.unlinkSync(tmpIn); fs.unlinkSync(tmpOut); } catch {} });
    stream.on('error', () => { try { fs.unlinkSync(tmpIn); fs.unlinkSync(tmpOut); } catch {} });

  } catch (err) {
    console.error('[convert]', err.message);
    try { fs.unlinkSync(tmpIn); } catch {}
    try { fs.unlinkSync(tmpOut); } catch {}
    if (!res.headersSent) res.status(502).json({ error: err.message });
  }
});

// ─── /fetch — universal proxy ─────────────────────────────────────────────────
app.get('/fetch', async (req, res) => {
  const target = req.query.url;
  if (!target) return res.status(400).json({ error: 'Missing url' });
  try {
    const r = await fetchRaw(target);
    const ct = r.headers['content-type'] || 'text/plain; charset=utf-8';
    res.set('Content-Type', ct);
    res.set('X-Final-Url', r.url);
    if ((ct.includes('image/') && !ct.includes('svg')) || ct.includes('font/') || ct.includes('application/font') || ct.includes('application/octet-stream') || ct.includes('application/x-font') || ct.includes('video/') || ct.includes('audio/')) res.send(r.buffer);
    else res.send(r.body);
  } catch (err) {
    console.error('[fetch]', err.message);
    res.status(502).json({ error: err.message });
  }
});

// ─── Helpers ──────────────────────────────────────────────────────────────────
function resolveHref(href, base) {
  if (!href) return null;
  try {
    href = href.trim();
    if (/^(data:|javascript:|#|\s)/.test(href)) return null;
    if (href.startsWith('//')) return 'https:' + href;
    if (/^https?:/.test(href)) return href;
    return new URL(href, base).href;
  } catch { return null; }
}

// Decode Next.js image optimizer URLs: /_next/image?url=%2Flogo.png&w=...
function resolveNextJsUrl(src, origin) {
  if (!src) return null;
  try {
    const u = new URL(src, origin);
    if (u.pathname === '/_next/image') {
      const real = u.searchParams.get('url');
      if (real) return resolveHref(decodeURIComponent(real), origin);
    }
    if (u.pathname.includes('/_nuxt/image') || u.pathname.includes('/gatsby-image-cdn')) {
      const real = u.searchParams.get('url') || u.searchParams.get('src');
      if (real) return resolveHref(decodeURIComponent(real), origin);
    }
  } catch {}
  return null;
}

// Get the best src from an <img> tag string
function getBestImgSrc(tag, origin) {
  // 1. srcset — pick highest res
  const srcset = tag.match(/srcset=["']([^"']+)["']/i)?.[1]
               || tag.match(/data-srcset=["']([^"']+)["']/i)?.[1];
  if (srcset) {
    const parts = srcset.split(',').map(s => s.trim().split(/\s+/)[0]).filter(Boolean);
    for (const s of parts.reverse()) {
      const nxt = resolveNextJsUrl(s, origin);
      if (nxt) return { src: nxt, fromSrcset: true };
      const resolved = resolveHref(s, origin);
      if (resolved && !resolved.includes('data:')) return { src: resolved, fromSrcset: true };
    }
  }
  // 2. src / data-src / data-lazy …
  for (const attr of ['src', 'data-src', 'data-lazy', 'data-original', 'data-image']) {
    const val = tag.match(new RegExp(`${attr}=["']([^"']+)["']`, 'i'))?.[1];
    if (!val || val.startsWith('data:image/gif') || val === '') continue;
    const nxt = resolveNextJsUrl(val, origin);
    if (nxt) return { src: nxt };
    const resolved = resolveHref(val, origin);
    if (resolved) return { src: resolved };
  }
  return null;
}

function isLogoLike(url, alt = '', tagHtml = '') {
  const u = url.toLowerCase();
  const a = (alt || '').toLowerCase();
  const t = (tagHtml || '').toLowerCase();
  if (/\/(pixel|tracking|beacon|1x1|spacer|blank)/.test(u)) return false;
  if (/\.(ico)$/.test(u)) return false;
  if (a.includes('logo') || a.includes('brand') || a.includes('home')) return 3;
  if (u.includes('logo') || u.includes('brand') || u.includes('wordmark')) return 2;
  if (t.includes('logo') || t.includes('brand') || t.includes('wordmark')) return 2;
  return 1;
}

// ─── JSON-LD Organization logo ───────────────────────────────────────────────
function extractJSONLDLogo(html, origin) {
  const blocks = [...html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  for (const block of blocks) {
    try {
      const data = JSON.parse(block[1].trim());
      const items = Array.isArray(data) ? data : [data, ...(data['@graph'] || [])];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const types = [].concat(item['@type'] || []);
        if (!types.some(t => /organization|website|brand|company|corporation/i.test(t || ''))) continue;
        const logo = item.logo;
        if (typeof logo === 'string' && logo) return resolveHref(logo, origin);
        if (logo && typeof logo === 'object') {
          const u = logo.url || logo.contentUrl || logo['@id'];
          if (u) return resolveHref(u, origin);
        }
      }
    } catch {}
  }
  return null;
}

// ─── Extract header/nav sections ─────────────────────────────────────────────
function extractHeaderSections(html) {
  const sections = [];
  for (const m of (html.match(/<header[\s>][\s\S]{0,40000}?<\/header>/gi) || [])) sections.push({ html: m, weight: 10 });
  // Navs — but limit to first few (skip large footer navs)
  const navs = html.match(/<nav[\s>][\s\S]{0,20000}?<\/nav>/gi) || [];
  for (const m of navs.slice(0, 3)) sections.push({ html: m, weight: 8 });
  for (const m of (html.match(/<[a-z][^>]+role=["'](banner|navigation)["'][^>]*>[\s\S]{0,20000}?<\/[a-z]+>/gi) || [])) sections.push({ html: m, weight: 9 });
  for (const m of (html.match(/<[a-z][^>]+class=["'][^"']*(navbar|topbar|masthead|site-header|globalnav|global-nav|main-nav|primary-nav)[^"']*["'][^>]*>[\s\S]{0,20000}?<\/[a-z]+>/gi) || [])) sections.push({ html: m, weight: 7 });
  // Also match id-based navs (e.g., Apple's #globalnav)
  for (const m of (html.match(/<[a-z][^>]+id=["'][^"']*(globalnav|global-nav|main-nav|site-nav|header)[^"']*["'][^>]*>[\s\S]{0,20000}?<\/[a-z]+>/gi) || [])) sections.push({ html: m, weight: 9 });

  // ── <noscript> fallback — SPAs often include logo here ──
  if (!sections.length) {
    for (const m of (html.match(/<noscript[^>]*>([\s\S]{0,50000}?)<\/noscript>/gi) || [])) {
      // Look for header/nav inside noscript
      for (const h of (m.match(/<header[\s>][\s\S]{0,40000}?<\/header>/gi) || [])) sections.push({ html: h, weight: 10 });
      for (const n of (m.match(/<nav[\s>][\s\S]{0,20000}?<\/nav>/gi) || [])) sections.push({ html: n, weight: 8 });
      // Also look for div.logo / div.header inside noscript
      for (const d of (m.match(/<div[^>]+class=["'][^"']*(header|logo|brand)[^"']*["'][^>]*>[\s\S]{0,10000}/gi) || [])) sections.push({ html: d, weight: 8 });
    }
    if (sections.length) console.log('[logo] Found header/logo sections in <noscript> fallback');
  }

  // ── Scan ANY <div class="logo"> / <a class="logo"> anywhere in the page ──
  if (!sections.length) {
    for (const m of (html.match(/<(?:div|a|span)[^>]+(?:class|id)=["'][^"']*(?:logo|brand|site-logo)[^"']*["'][^>]*>[\s\S]{0,10000}/gi) || [])) {
      sections.push({ html: m, weight: 6 });
    }
    if (sections.length) console.log('[logo] Found logo containers in page body');
  }

  return sections;
}

// ─── SVG extractor ────────────────────────────────────────────────────────────
function extractAllSVGs(html) {
  const svgs = [];
  let pos = 0;
  while (pos < html.length) {
    const si = html.indexOf('<svg', pos);
    if (si < 0) break;
    // Make sure it's actually <svg> or <svg ...>
    const nextChar = html[si + 4];
    if (nextChar !== ' ' && nextChar !== '>' && nextChar !== '\n' && nextChar !== '\t' && nextChar !== '\r') { pos = si + 4; continue; }
    let depth = 0, i = si;
    while (i < html.length) {
      if (i < html.length - 4 && html.slice(i, i + 4) === '<svg' && /[\s>]/.test(html[i + 4])) { depth++; i += 4; continue; }
      if (i < html.length - 6 && html.slice(i, i + 6).toLowerCase() === '</svg>') { depth--; if (depth <= 0) { svgs.push({ start: si, content: html.slice(si, i + 6) }); pos = i + 6; break; } i += 6; continue; }
      i++;
    }
    if (depth > 0) break; // malformed
  }
  return svgs;
}

function extractFirstSVG(html) {
  const all = extractAllSVGs(html);
  return all.length ? all[0].content : null;
}

// ─── SVG quality analysis ─────────────────────────────────────────────────────
function analyzeSVG(svgStr) {
  // Parse viewBox
  const vb = svgStr.match(/viewBox=["']([^"']+)["']/i)?.[1];
  let vbW = 0, vbH = 0;
  if (vb) { const p = vb.split(/[\s,]+/).map(Number); vbW = p[2] || 0; vbH = p[3] || 0; }
  // Parse width/height attrs
  const wAttr = parseFloat(svgStr.match(/\bwidth=["'](\d+)/i)?.[1] || '0');
  const hAttr = parseFloat(svgStr.match(/\bheight=["'](\d+)/i)?.[1] || '0');
  const w = vbW || wAttr || 0;
  const h = vbH || hAttr || 0;
  const area = w * h;
  const isSmallIcon = (w > 0 && w <= 24 && h > 0 && h <= 24) || (area > 0 && area <= 576);
  const isMediumIcon = (w > 0 && w <= 32 && h > 0 && h <= 32);
  const isSquareIcon = w > 0 && h > 0 && w === h && (w >= 64); // 64x64, 128x128, 256x256, 512x512 — common favicon sizes
  const ariaHidden = /aria-hidden=["']true["']/i.test(svgStr);
  const hasCurrentColor = /fill=["']currentColor["']/i.test(svgStr) || /stroke=["']currentColor["']/i.test(svgStr);
  // Count paths — more paths = more complex = more likely a logo
  const pathCount = (svgStr.match(/<path[\s>]/gi) || []).length;
  const hasText = /<text[\s>]/i.test(svgStr);
  const hasClipPath = /clip-path/i.test(svgStr);
  return { w, h, area, isSmallIcon, isMediumIcon, isSquareIcon, ariaHidden, hasCurrentColor, pathCount, hasText, hasClipPath, len: svgStr.length };
}

function svgScore(svgStr, context = '') {
  const a = analyzeSVG(svgStr);
  let score = 0;
  // Size scoring
  if (a.isSmallIcon) score -= 50; // 24x24 icons — almost never logos
  if (a.isMediumIcon && !a.isSmallIcon) score -= 20;
  if (a.ariaHidden && a.isSmallIcon) score -= 80; // hidden small icon = definitely not a logo
  if (a.ariaHidden && a.isMediumIcon) score -= 40;
  if (a.isSquareIcon) score -= 25; // square SVGs are typically favicons, not logos
  if (a.w > 48 || a.area > 3000) score += 15; // larger SVGs more likely logos
  if (a.w > 100 || a.area > 10000) score += 10;
  // Complexity scoring
  if (a.pathCount >= 3) score += 10;
  if (a.pathCount >= 6) score += 5;
  if (a.hasText) score += 15; // text in SVG = likely a wordmark
  if (a.hasClipPath) score += 5;
  if (a.len > 300) score += 5; // non-trivial
  if (a.len > 1000) score += 5;
  // Penalty for currentColor (icon system style)
  if (a.hasCurrentColor && a.isSmallIcon) score -= 30;
  // Context bonus
  if (context === 'logo-container') score += 30;
  if (context === 'home-link') score += 15;
  return score;
}

// ─── Main logo finder ────────────────────────────────────────────────────────
function findLogoInHTML(html, origin) {
  const candidates = [];
  const sections = extractHeaderSections(html);

  for (const { html: sec, weight } of sections) {

    // ① <img> tags in navbar — detect logos by name, class, id, alt, src, position
    const imgTags = [...sec.matchAll(/<img\s[^>]+>/gi)];
    let isFirstImg = true;
    for (const imgM of imgTags) {
      const tag = imgM[0];
      const alt = tag.match(/alt=["']([^"']*)["']/i)?.[1] || '';
      const cls = tag.match(/class=["']([^"']*)["']/i)?.[1] || '';
      const id  = tag.match(/\bid=["']([^"']*)["']/i)?.[1] || '';
      const title = tag.match(/title=["']([^"']*)["']/i)?.[1] || '';
      const best = getBestImgSrc(tag, origin);
      if (!best) continue;
      const srcLower = best.src.toLowerCase();
      // Skip tiny pixel/tracker images
      if (/\/(pixel|tracking|beacon|1x1|spacer|blank)/.test(srcLower)) continue;
      if (/\.(ico)$/.test(srcLower)) continue;

      let score = 0;
      const altL = alt.toLowerCase(), clsL = cls.toLowerCase(), idL = id.toLowerCase(), titleL = title.toLowerCase();
      // Extract filename from URL path
      const srcFilename = srcLower.split('/').pop().split('?')[0].split('#')[0];

      // Direct logo indicators in alt/class/id/title
      if (altL.includes('logo') || altL.includes('brand')) score += 60;
      if (clsL.includes('logo') || clsL.includes('brand') || clsL.includes('wordmark')) score += 55;
      if (idL.includes('logo') || idL.includes('brand') || idL.includes('wordmark')) score += 55;
      if (titleL.includes('logo') || titleL.includes('brand')) score += 50;

      // Logo in src path (any part of URL)
      if (srcLower.includes('logo') || srcLower.includes('brand') || srcLower.includes('wordmark')) score += 50;
      // Filename is literally logo.png, logo.svg, logo-*.ext, etc. (strongest filename signal)
      if (/^logo[\-_.]/.test(srcFilename) || srcFilename === 'logo' || srcFilename === 'logo.png' || srcFilename === 'logo.svg' || srcFilename === 'logo.webp' || srcFilename === 'logo.jpg') score += 65;

      // Check parent context — if img is inside a tag with "logo" in class/id
      const imgIdx = imgM.index;
      const before = sec.slice(Math.max(0, imgIdx - 300), imgIdx);
      if (/<[a-z][^>]*(class|id)=["'][^"']*logo[^"']*["']/i.test(before)) score += 45;

      // First <img> in a header/nav section = very likely the logo
      if (isFirstImg) { score += 20; isFirstImg = false; }

      // Home link context / Next.js
      if (tag.includes('data-nimg') || tag.includes('/_next/image')) score += 10;
      // SVG preference
      if (srcLower.endsWith('.svg') || srcLower.includes('.svg?')) score += 20;
      // PNG/WebP in header still valuable
      if (srcLower.endsWith('.png') || srcLower.includes('.png?') || srcLower.endsWith('.webp')) score += 5;

      // Include if any logo signal OR if it's the first img in navbar (score >= 20)
      if (score > 0) {
        candidates.push({
          type: srcLower.includes('.svg') ? 'img-svg' : 'img-png',
          src: best.src, tag, score: weight * 10 + score
        });
      }
    }

    // ② Containers with logo/brand class or id — look for SVGs AND imgs
    const logoContainers = [
      ...sec.matchAll(/<[a-z][^>]*class=["'][^"']*(?:logo|brand|wordmark|logotype|site-logo)[^"']*["'][^>]*>([\s\S]{0,8000})/gi),
      ...sec.matchAll(/<[a-z][^>]*id=["'][^"']*(?:logo|brand|wordmark)[^"']*["'][^>]*>([\s\S]{0,8000})/gi),
      ...sec.matchAll(/<[a-z][^>]*aria-label=["'][^"']*(?:logo|home|brand)[^"']*["'][^>]*>([\s\S]{0,5000})/gi),
    ];
    for (const m of logoContainers) {
      // Find ALL SVGs in this container and pick the best one
      const svgsInContainer = extractAllSVGs(m[1]);
      for (const { content: svg } of svgsInContainer) {
        if (svg.length < 80 || svg.length > 300000) continue;
        const sc = svgScore(svg, 'logo-container');
        if (sc > -20) // allow if not clearly an icon
          candidates.push({ type: 'inline-svg', content: svg, score: weight * 10 + sc + 30 });
      }
      // Also check imgs in logo containers
      const innerImgs = [...m[1].matchAll(/<img\s[^>]+>/gi)];
      for (const imgM of innerImgs) {
        const best = getBestImgSrc(imgM[0], origin);
        if (best) {
          const srcLower = best.src.toLowerCase();
          candidates.push({
            type: srcLower.includes('.svg') ? 'img-svg' : 'img-png',
            src: best.src, tag: imgM[0],
            score: weight * 10 + 40
          });
        }
      }
    }

    // ③ SVG inside <a href="/"> (home link — also matches /fr/, /en-us/, etc.)
    const homeLinks = [...sec.matchAll(/<a\s[^>]*href=["'](?:\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?|\.\/|\.\.\/|(?:https?:\/\/[^"'\/]*\/?)?)["'][^>]*>([\s\S]*?)<\/a>/gi)];
    for (const link of homeLinks) {
      const svgsInLink = extractAllSVGs(link[1]);
      for (const { content: svg } of svgsInLink) {
        if (svg.length < 80 || svg.length > 300000) continue;
        const sc = svgScore(svg, 'home-link');
        if (sc > -10) // filter out obvious small icons
          candidates.push({ type: 'inline-svg', content: svg, score: weight * 5 + sc + 10 });
      }
      // Also check img tags in home links
      const innerImgs = [...link[1].matchAll(/<img\s[^>]+>/gi)];
      for (const imgM of innerImgs) {
        const best = getBestImgSrc(imgM[0], origin);
        if (best) {
          const srcLower = best.src.toLowerCase();
          let bonus = 0;
          if (srcLower.includes('logo')) bonus += 40;
          if (srcLower.includes('.svg')) bonus += 15;
          candidates.push({
            type: srcLower.includes('.svg') ? 'img-svg' : 'img-png',
            src: best.src, tag: imgM[0],
            score: weight * 5 + 10 + bonus
          });
        }
      }
    }
  }

  // ③b Scan <link rel="preload" as="image"> for logo URLs
  for (const m of html.matchAll(/<link[^>]+rel=["']preload["'][^>]+as=["']image["'][^>]+href=["']([^"']+)["']/gi)) {
    const href = resolveHref(m[1], origin);
    if (!href) continue;
    const hrefLower = href.toLowerCase();
    if (hrefLower.includes('logo') || hrefLower.includes('brand')) {
      const isSvg = hrefLower.includes('.svg');
      candidates.push({ type: isSvg ? 'img-svg' : 'img-png', src: href, tag: m[0], score: 80 });
    }
  }
  // Also check reverse attr order: as before href
  for (const m of html.matchAll(/<link[^>]+href=["']([^"']+)["'][^>]+rel=["']preload["'][^>]+as=["']image["']/gi)) {
    const href = resolveHref(m[1], origin);
    if (!href) continue;
    const hrefLower = href.toLowerCase();
    if (hrefLower.includes('logo') || hrefLower.includes('brand')) {
      const isSvg = hrefLower.includes('.svg');
      if (!candidates.some(c => c.src === href)) {
        candidates.push({ type: isSvg ? 'img-svg' : 'img-png', src: href, tag: m[0], score: 80 });
      }
    }
  }

  // ③c Scan __NEXT_DATA__ / inline JSON scripts for logo image URLs
  if (!candidates.length || candidates.every(c => c.score < 30)) {
    for (const m of html.matchAll(/<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/gi)) {
      const json = m[1];
      // Find URLs containing "logo" in the JSON
      for (const u of json.matchAll(/(?:src|url|image|logo|icon)["']\s*:\s*["']((?:https?:)?\/\/[^"']*logo[^"']*\.(?:svg|png|webp|jpg)(?:\?[^"']*)?)["']/gi)) {
        const href = resolveHref(u[1], origin);
        if (href) {
          const hrefLower = href.toLowerCase();
          const isSvg = hrefLower.includes('.svg');
          candidates.push({ type: isSvg ? 'img-svg' : 'img-png', src: href, tag: '__NEXT_DATA__', score: 70 });
        }
      }
    }
  }

  // ③d Scan ALL SVGs in the page for <title>...logo...</title> or aria-label with logo
  if (!candidates.length || candidates.every(c => c.score < 30)) {
    for (const svgObj of extractAllSVGs(html)) {
      const svg = svgObj.content;
      if (svg.length < 200 || svg.length > 300000) continue;
      const titleM = svg.match(/<title[^>]*>([^<]*)<\/title>/i);
      const ariaLabel = svg.match(/aria-label=["']([^"']*)["']/i)?.[1] || '';
      if ((titleM && /logo|brand/i.test(titleM[1])) || /logo|brand/i.test(ariaLabel)) {
        const sc = svgScore(svg, 'logo-container');
        candidates.push({ type: 'inline-svg', content: svg, score: 75 + sc });
        console.log('[logo] Found SVG with logo in <title>/' + 'aria-label (' + svg.length + 'b)');
      }
    }
  }

  // ④ If no header sections found, scan full page for img tags with logo in filename
  if (!sections.length) {
    console.log('[logo] No header/nav sections found — scanning full page for logo images');
    for (const m of html.matchAll(/<img\s[^>]+>/gi)) {
      const tag = m[0];
      const best = getBestImgSrc(tag, origin);
      if (!best) continue;
      const srcLower = best.src.toLowerCase();
      const srcFilename = srcLower.split('/').pop().split('?')[0].split('#')[0];
      if (/\/(pixel|tracking|beacon|1x1|spacer|blank)/.test(srcLower)) continue;
      const alt = tag.match(/alt=["']([^"']*)["']/i)?.[1] || '';
      let score = 0;
      if (/^logo[\-_.]/.test(srcFilename) || /^corp[_-]?logo/.test(srcFilename)) score += 70;
      if (srcLower.includes('logo') || srcLower.includes('brand')) score += 50;
      if (alt.toLowerCase().includes('logo') || alt.toLowerCase().includes('brand')) score += 60;
      if (score > 0) {
        const ext = srcLower.match(/\.(svg|png|gif|jpg|jpeg|webp)/)?.[1] || 'png';
        candidates.push({ type: ext === 'svg' ? 'img-svg' : 'img-png', src: best.src, tag, score });
      }
    }
  }

  // ⑤ Global fallback: SVG with logo class/id anywhere in page
  const bestIsSquareIcon = candidates.length && candidates[0].type === 'inline-svg' && candidates[0].content && analyzeSVG(candidates[0].content).isSquareIcon;
  if (!candidates.length || candidates.every(c => c.score < 20) || bestIsSquareIcon) {
    for (const m of html.matchAll(/<svg[^>]*(class|id)=["'][^"']*(logo|brand|wordmark)[^"']*["'][^>]*>[\s\S]*?<\/svg>/gi)) {
      if (m[0].length > 80 && m[0].length < 300000) {
        const sc = svgScore(m[0], 'logo-container');
        candidates.push({ type: 'inline-svg', content: m[0], score: 20 + sc });
      }
    }
    // img with logo in src/alt anywhere in page
    for (const m of html.matchAll(/<img[^>]+>/gi)) {
      const tag = m[0];
      const alt = tag.match(/alt=["']([^"']*)["']/i)?.[1] || '';
      const src = tag.match(/src=["']([^"']*)["']/i)?.[1] || '';
      const srcLower = src.toLowerCase();
      const srcFilename = srcLower.split('/').pop().split('?')[0].split('#')[0];
      const hasLogo = alt.toLowerCase().includes('logo') || srcLower.includes('logo') || /^corp[_-]?logo/.test(srcFilename);
      if (!hasLogo) continue;
      if (/\/(pixel|tracking|beacon|1x1|spacer|blank)/.test(srcLower)) continue;
      const best = getBestImgSrc(tag, origin);
      if (best) {
        const bSrcLower = best.src.toLowerCase();
        let score = 15;
        if (/^logo[\-_.]/.test(srcFilename) || /^corp[_-]?logo/.test(srcFilename)) score = 55;
        candidates.push({ type: bSrcLower.includes('.svg') ? 'img-svg' : 'img-png', src: best.src, tag, score });
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  if (candidates.length) console.log('[logo] Top candidates:', candidates.slice(0, 3).map(c => ({ type: c.type, score: c.score, src: c.src?.substring(0, 80) || '(inline ' + (c.content||'').length + 'b)' })));
  return candidates; // return ALL candidates, sorted by score
}

// ─── /logo — main logo extractor ─────────────────────────────────────────────
app.get('/logo', async (req, res) => {
  const siteUrl = req.query.url;
  if (!siteUrl) return res.status(400).json({ error: 'Missing url' });

  const result = { svg: null, svgSrc: null, png: null, source: null, domain: null };
  let base;
  try { base = new URL(siteUrl); result.domain = base.hostname; }
  catch { return res.status(400).json({ error: 'Invalid URL' }); }

  const origin = base.origin;
  let html = '';

  try {
    console.log('[logo] Fetching:', siteUrl);
    const r = await fetchRaw(siteUrl);
    html = r.body;
  } catch(err) {
    console.error('[logo] HTML fetch failed:', err.message);
  }

  if (html) {
    // ─── STEP 1: HTML-based logo detection ─────────────────────────────────
    const candidates = findLogoInHTML(html, origin);
    const bestScore = candidates.length ? candidates[0].score : 0;

    // ─── STEP 2: JSON-LD Organization logo ────────────────────────────────
    const jldLogo = extractJSONLDLogo(html, origin);
    if (jldLogo) console.log('[logo] JSON-LD logo:', jldLogo);

    // If HTML candidates are weak (score < 30), try JSON-LD first
    if (jldLogo && bestScore < 30) {
      if (jldLogo.includes('.svg')) {
        try {
          const r = await fetchRaw(jldLogo);
          if (r.status === 200 && r.body.includes('<svg')) {
            const analysis = analyzeSVG(r.body);
            if (!analysis.isSquareIcon) {
              result.svg = r.body; result.svgSrc = jldLogo; result.source = 'jsonld-svg';
              console.log('[logo] Using JSON-LD SVG (HTML candidates weak, score:', bestScore + ')');
            }
          }
        } catch {}
      }
      if (!result.svg && !result.png) { result.png = jldLogo; result.source = 'jsonld'; console.log('[logo] Using JSON-LD PNG'); }
    }

    // Process HTML candidates
    for (const candidate of candidates.slice(0, 8)) {
      if (result.svg) break;
      if (candidate.type === 'inline-svg') {
        const analysis = analyzeSVG(candidate.content);
        if (analysis.isSmallIcon && candidate.score < 50) {
          console.log('[logo] Skip inline SVG (small icon:', analysis.w + 'x' + analysis.h + ', score:', candidate.score + ')');
          continue;
        }
        // Skip square icons (favicons) when there are img-png candidates available
        if (analysis.isSquareIcon && candidates.some(c => c.type === 'img-png' && c.score > 30)) {
          console.log('[logo] Skip square icon SVG (' + analysis.w + 'x' + analysis.h + '), prefer PNG candidate');
          continue;
        }
        result.svg = candidate.content; result.source = 'navbar-svg-inline';
        console.log('[logo] Using inline SVG, score:', candidate.score, 'size:', analysis.w + 'x' + analysis.h);
      } else if (candidate.type === 'img-svg') {
        try {
          const r = await fetchRaw(candidate.src);
          if (r.status === 200 && r.body.includes('<svg')) {
            const analysis = analyzeSVG(r.body);
            if (analysis.isSmallIcon || analysis.isMediumIcon) {
              console.log('[logo] Skip fetched SVG (small:', analysis.w + 'x' + analysis.h, candidate.src.substring(0, 60) + ')');
              continue;
            }
            result.svg = r.body; result.svgSrc = candidate.src; result.source = 'navbar-img-svg';
            console.log('[logo] Using img-svg:', candidate.src.substring(0, 80));
          }
        } catch {}
      } else if (candidate.type === 'img-png' && !result.png) {
        result.png = candidate.src; result.source = 'navbar-img-png';
        console.log('[logo] Using img-png:', candidate.src.substring(0, 80));
      }
    }

    // JSON-LD as supplement for PNG if not already set
    if (jldLogo && !result.png) {
      result.png = jldLogo;
      if (!result.source) result.source = 'jsonld';
    }

    // ─── STEP 3: SVG favicon link ─────────────────────────────────────────
    if (!result.svg) {
      const svgLinkM = html.match(/<link[^>]+rel=["'][^"']*icon[^"']*["'][^>]+href=["']([^"']*\.svg[^"']*)["']/i)
                    || html.match(/<link[^>]+href=["']([^"']*\.svg[^"']*)["'][^>]+rel=["'][^"']*icon[^"']*["']/i);
      if (svgLinkM) {
        const svgFavUrl = resolveHref(svgLinkM[1], origin);
        if (svgFavUrl) {
          try {
            const r = await fetchRaw(svgFavUrl);
            if (r.status === 200 && r.body.includes('<svg')) { result.svg = r.body; result.svgSrc = svgFavUrl; result.source = 'favicon-svg-link'; }
          } catch {}
        }
      }
    }

    // ─── STEP 4: Apple touch icon (PNG fallback) ──────────────────────────
    if (!result.png) {
      const atiM = html.match(/<link[^>]+rel=["'][^"']*apple-touch-icon[^"']*["'][^>]+href=["']([^"']+)["']/i)
                || html.match(/<link[^>]+href=["']([^"']+)["'][^>]+rel=["'][^"']*apple-touch-icon[^"']*["']/i);
      if (atiM) {
        const atiUrl = resolveHref(atiM[1], origin);
        if (atiUrl) { result.png = atiUrl; result.source = result.source || 'apple-touch-icon'; }
      }
    }

    // ─── STEP 5: og:image (last resort) ───────────────────────────────────
    if (!result.svg && !result.png) {
      const ogM = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
               || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
      if (ogM) {
        const ogUrl = resolveHref(ogM[1], origin);
        if (ogUrl) { result.png = ogUrl; result.source = 'og:image'; }
      }
    }
  }

  // Step 2: Probe common logo paths (SVG + PNG)
  const domainSlug = base.hostname.replace(/^www\./, '').split('.')[0];
  if (!result.svg) {
    const svgPaths = [
      '/logo.svg', '/logo-full.svg', '/logo-dark.svg', '/logo-white.svg', '/logo-mark.svg',
      `/logo-${domainSlug}.svg`,
      '/brand/logo.svg', '/brand/logo-full.svg', '/brand/mark.svg',
      '/assets/logo.svg', '/assets/images/logo.svg', '/assets/brand/logo.svg',
      '/assets/img/logo.svg', '/assets/svg/logo.svg', '/assets/svgs/logo.svg',
      '/static/logo.svg', '/static/images/logo.svg', '/static/img/logo.svg',
      '/static/media/logo.svg', '/static/brand/logo.svg',
      '/public/logo.svg', '/public/images/logo.svg',
      '/images/logo.svg', '/img/logo.svg', '/media/logo.svg',
      '/dist/logo.svg', '/dist/assets/logo.svg', '/build/logo.svg',
      '/resources/logo.svg', '/content/logo.svg',
      '/favicon.svg', '/icon.svg',
    ];
    const probeResults = await Promise.allSettled(svgPaths.map(async p => {
      const url = origin + p;
      try {
        const r = await fetchRaw(url);
        if (r.status === 200 && r.body) {
          const trimmed = r.body.trim();
          // Must be an actual SVG file, not an HTML page that contains an SVG
          const isSvgFile = (trimmed.startsWith('<svg') || trimmed.startsWith('<?xml')) && trimmed.includes('<svg') && !trimmed.includes('<!DOCTYPE') && !trimmed.includes('<html');
          if (isSvgFile) return { url, content: r.body };
        }
      } catch {}
      return null;
    }));
    const hit = probeResults.find(r => r.status === 'fulfilled' && r.value);
    if (hit) {
      result.svg = hit.value.content; result.svgSrc = hit.value.url; result.source = 'probed-path';
      console.log('[logo] SVG path probe hit:', hit.value.url);
    }
  }
  // Probe PNG/WebP logo paths if no PNG found yet
  if (!result.png) {
    const pngPaths = [
      '/logo.png', '/logo-full.png', '/logo-dark.png', '/logo-white.png',
      `/logo-${domainSlug}.png`,
      '/brand/logo.png', '/assets/logo.png', '/assets/images/logo.png',
      '/assets/img/logo.png', '/static/logo.png', '/static/images/logo.png',
      '/public/logo.png', '/images/logo.png', '/img/logo.png',
      '/logo.webp', '/assets/logo.webp', '/images/logo.webp',
    ];
    const pngResults = await Promise.allSettled(pngPaths.map(async p => {
      const url = origin + p;
      try {
        const r = await fetchRaw(url);
        if (r.status === 200 && r.headers['content-type']?.startsWith('image'))
          return { url };
      } catch {}
      return null;
    }));
    const pngHit = pngResults.find(r => r.status === 'fulfilled' && r.value);
    if (pngHit) {
      result.png = pngHit.value.url; result.source = result.source || 'probed-png-path';
      console.log('[logo] PNG path probe hit:', pngHit.value.url);
    }
  }

  // Step 3: Probe apple-touch-icon directly if no PNG yet
  if (!result.png) {
    const atiPaths = ['/apple-touch-icon.png', '/apple-touch-icon-precomposed.png', '/apple-touch-icon-180x180.png'];
    const atiResults = await Promise.allSettled(atiPaths.map(async p => {
      try {
        const r = await fetchRaw(origin + p);
        if (r.status === 200 && r.headers['content-type']?.startsWith('image')) return origin + p;
      } catch {}
      return null;
    }));
    const atiHit = atiResults.find(r => r.status === 'fulfilled' && r.value);
    if (atiHit) {
      result.png = atiHit.value;
      result.source = result.source || 'apple-touch-icon-probed';
      console.log('[logo] Apple touch icon probed:', atiHit.value);
    }
  }

  // Step 4: Logo API fallback (Clearbit → Google Favicons)
  if (!result.png) {
    const domain = base.hostname.replace(/^www\./, '');
    // Try Clearbit
    try {
      const cr = await fetchRaw(`https://logo.clearbit.com/${domain}`);
      if (cr.status === 200 && cr.headers['content-type']?.startsWith('image')) {
        result.png = `https://logo.clearbit.com/${domain}`;
        if (!result.source) result.source = 'clearbit';
        console.log('[logo] Clearbit OK for', domain);
      }
    } catch { console.log('[logo] Clearbit unavailable'); }
    // Google Favicon (high-res) — last resort
    if (!result.png) {
      const googleFavUrl = `https://www.google.com/s2/favicons?domain=${domain}&sz=256`;
      result.png = googleFavUrl;
      if (!result.source) result.source = 'google-favicon';
      console.log('[logo] Fallback to Google Favicon for', domain);
    }
  }

  // Step 4: /favicon.svg direct
  if (!result.svg) {
    try {
      const r = await fetchRaw(origin + '/favicon.svg');
      const trimmed = (r.body || '').trim();
      const isSvgFile = (trimmed.startsWith('<svg') || trimmed.startsWith('<?xml')) && trimmed.includes('<svg') && !trimmed.includes('<!DOCTYPE') && !trimmed.includes('<html');
      if (r.status === 200 && isSvgFile) {
        result.svg = r.body; result.svgSrc = origin + '/favicon.svg';
        result.source = result.source || 'favicon-svg';
      }
    } catch {}
  }

  console.log('[logo] Done — source:', result.source, '| SVG:', !!result.svg, '| PNG:', !!result.png);
  res.json(result);
});

// ─── /probe ───────────────────────────────────────────────────────────────────
app.get('/probe', async (req, res) => {
  const base = req.query.base;
  if (!base) return res.status(400).json({ error: 'Missing base' });
  const paths = ['/logo.svg','/logo-mark.svg','/brand/logo.svg','/assets/logo.svg',
    '/assets/images/logo.svg','/static/logo.svg','/images/logo.svg','/img/logo.svg','/favicon.svg','/icon.svg'];
  const found = [];
  await Promise.allSettled(paths.map(async p => {
    const url = new URL(p, base).href;
    try { const r = await fetchRaw(url); if (r.status === 200 && r.body?.includes('<svg')) found.push({ url, content: r.body }); } catch {}
  }));
  res.json({ found });
});

// ─── /colors ──────────────────────────────────────────────────────────────────
app.get('/colors', async (req, res) => {
  const siteUrl = req.query.url;
  if (!siteUrl) return res.status(400).json({ error: 'Missing url' });
  try {
    let base; try { base = new URL(siteUrl); } catch { return res.status(400).json({ error: 'Invalid URL' }); }
    const r = await fetchRaw(siteUrl);
    const html = r.body;
    const inlineStyles = (html.match(/<style[^>]*>([\s\S]*?)<\/style>/gi) || []).map(s => s.replace(/<\/?style[^>]*>/gi, '')).join('\n');
    const attrStyles   = (html.match(/style="([^"]+)"/gi) || []).join(';');
    const cssLinks = [...html.matchAll(/href=["']([^"']+\.css[^"']*)/gi)].map(m => resolveHref(m[1], base.origin)).filter(Boolean).slice(0, 5);
    const cssResults = await Promise.allSettled(cssLinks.map(l => fetchRaw(l)));
    const fetchedCSS = cssResults.filter(r => r.status === 'fulfilled' && r.value?.body).map(r => r.value.body).join('\n');
    res.json({ css: [inlineStyles, attrStyles, fetchedCSS].join('\n') });
  } catch(err) {
    res.status(502).json({ error: err.message });
  }
});

// ─── Start & auto-open browser ────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log('');
  console.log('  ╔═══════════════════════════════════════════╗');
  console.log('  ║     ✦  STUDIO CREA EXTRACTOR  v2         ║');
  console.log('  ║     Design Asset Inspector                ║');
  console.log(`  ║     → http://localhost:${PORT}              ║`);
  console.log('  ╚═══════════════════════════════════════════╝');
  console.log('');
  console.log('  Appuie sur Ctrl+C pour arrêter le serveur.');
  console.log('');

  // Auto-open in default browser (seulement en local, pas sur serveur cloud)
  if (!process.env.RENDER && !process.env.RAILWAY_ENVIRONMENT && !process.env.FLY_APP_NAME) {
    const openURL = `http://localhost:${PORT}`;
    const platform = process.platform;
    try {
      if (platform === 'darwin')       execSync(`open "${openURL}"`);
      else if (platform === 'win32')   execSync(`start "" "${openURL}"`);
      else                             execSync(`xdg-open "${openURL}"`);
    } catch { console.log('  ⓘ Ouvre manuellement :', openURL); }
  }
});
