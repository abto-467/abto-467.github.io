#!/usr/bin/env node
/**
 * update_news.mjs — 从 abto-467/horizon 拉取中文日报 Markdown，
 * 解析并生成个人主页资讯页所需的结构化数据 news/data.json。
 *
 * 用法:
 *   node scripts/update_news.mjs                  # 浅克隆 HORIZON_REPO 后解析
 *   node scripts/update_news.mjs --source <dir>   # 直接使用本地已有的 horizon 仓库
 *
 * 环境变量:
 *   HORIZON_REPO   默认 https://github.com/abto-467/horizon.git
 *   HORIZON_BRANCH 默认 main
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT_FILE = path.join(ROOT, 'news', 'data.json');

const HORIZON_REPO = process.env.HORIZON_REPO || 'https://github.com/abto-467/horizon.git';
const HORIZON_BRANCH = process.env.HORIZON_BRANCH || 'main';
const MAX_DIGESTS = 30;
const MAX_REFS = 30;

const FILE_RE = /^horizon-(\d{4}-\d{2}-\d{2})-zh\.md$/;

const PROFILE_IDS = new Map([
  ['科技新闻', 'tech-news'],
  ['机械与工科', 'engineering-news'],
  ['财经新闻', 'finance-news'],
  ['科技博客', 'tech-blog'],
]);

/** Horizon source_type 渠道 -> 页面显示名（仅分渠道，不细分具体媒体） */
const SOURCE_TYPE_LABELS = new Map([
  ['hackernews', 'Hacker News'],
  ['reddit', 'Reddit'],
  ['rss', 'RSS 媒体'],
  ['github', 'GitHub'],
  ['telegram', 'Telegram'],
  ['twitter', 'X / Twitter'],
  ['openbb', 'OpenBB'],
  ['gdelt', 'GDELT'],
  ['ossinsight', 'OSS Insight'],
]);

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : null;
}

function decodeEntities(input) {
  return input.replace(/&(?:amp|lt|gt|quot|#39|#x27|#\d+|#x[0-9a-fA-F]+);/g, (m) => {
    switch (m) {
      case '&amp;': return '&';
      case '&lt;': return '<';
      case '&gt;': return '>';
      case '&quot;': return '"';
      case '&#39;':
      case '&#x27;': return "'";
      default: {
        const hex = /^&#x([0-9a-fA-F]+);$/.exec(m);
        if (hex) {
          const code = parseInt(hex[1], 16);
          return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
        }
        const dec = /^&#(\d+);$/.exec(m);
        if (dec) {
          const code = parseInt(dec[1], 10);
          return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
        }
        return m;
      }
    }
  });
}

/** 还原 Horizon _escape_markdown 加上的反斜杠转义 */
function unescapeMarkdown(input) {
  return input.replace(/\\([\\`*_{}\[\]()<>#!|.+\->])/g, '$1');
}

function cleanText(input) {
  return decodeEntities(unescapeMarkdown(String(input)))
    .replace(/\u200b|\u2060|\ufeff/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

function isHttpUrl(value) {
  if (!value) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function parseHeadingLine(line) {
  let m = /^###\s+\[(.*)\]\((https?:\/\/[^\s)]+)\)\s*⭐️\s*([\d.]+|\?)\/10\s*$/.exec(line);
  if (m) {
    return {
      title: cleanText(m[1]),
      url: isHttpUrl(decodeEntities(m[2])) ? decodeEntities(m[2]) : null,
      score: m[3] === '?' ? null : Number(m[3]),
    };
  }
  m = /^###\s+(.*?)\s*⭐️\s*([\d.]+|\?)\/10\s*$/.exec(line);
  if (m) {
    return { title: cleanText(m[1]), url: null, score: m[2] === '?' ? null : Number(m[2]) };
  }
  return null;
}

function parseSourceLine(line) {
  const links = [];
  // 讨论链接由页面单独渲染，这里从来源文本里整段移除，避免「社区讨论」重复出现
  const text = line.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, url) => {
    const decoded = decodeEntities(url);
    if (isHttpUrl(decoded)) links.push({ label: cleanText(label), url: decoded });
    return '';
  });
  const cleaned = cleanText(text).replace(/\s*·\s*$/, '');
  // 来源行格式: "<source_type> · <subreddit|feed_name|author> · <时间> [· 讨论]"
  // 只取首段作为渠道类型（hackernews / rss / reddit / github ...）。
  const rawType = cleaned.split(' · ')[0].trim().toLowerCase();
  const type = /^[a-z][a-z0-9_]*$/.test(rawType) ? rawType : '';
  return { text: cleaned, discussion: links[0] || null, type };
}

/** 解析单个条目（anchor 之后到下一个 anchor / 分组结束之间的 Markdown） */
function parseItem(segment, anchorId) {
  const lines = segment.replace(/\r\n/g, '\n').split('\n');
  const hi = lines.findIndex((l) => l.startsWith('### '));
  if (hi === -1) return null;
  const head = parseHeadingLine(lines[hi].trim());
  if (!head) return null;

  let rest = lines.slice(hi + 1).join('\n');

  // 去掉条目的分隔线
  rest = rest.replace(/^\s*---\s*$/gm, '');

  // 参考链接（<details> 块）
  const references = [];
  rest = rest.replace(/<details>[\s\S]*?<\/details>/g, (block) => {
    const liRe = /<li>\s*(?:<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>|([\s\S]*?))\s*<\/li>/g;
    let mm;
    while ((mm = liRe.exec(block)) && references.length < MAX_REFS) {
      const url = mm[1] ? decodeEntities(mm[1]) : null;
      references.push({
        title: cleanText(mm[2] != null ? mm[2] : mm[3]),
        url: url && isHttpUrl(url) ? url : null,
      });
    }
    return '\n';
  });

  // 标签
  const tags = [];
  rest = rest.replace(/^\*\*标签\*\*:[ \t]*(.*)$/gm, (_m, list) => {
    const tagRe = /`([^`]+)`/g;
    let t;
    while ((t = tagRe.exec(list))) {
      const tag = cleanText(t[1]).replace(/^#/, '');
      if (tag) tags.push(tag);
    }
    return '\n';
  });

  // 按空行分段
  const paras = rest.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const blocks = [];
  let content = '';
  let sourceLine = null;

  for (const para of paras) {
    const bm = /^\*\*「([\s\S]+?)」\*\*\s*([\s\S]*)$/.exec(para);
    if (bm) {
      const title = cleanText(bm[1]);
      const body = cleanText(bm[2]);
      if (title && body) blocks.push({ title, content: body });
      continue;
    }
    if (!content) {
      content = cleanText(para);
    } else if (!sourceLine) {
      sourceLine = parseSourceLine(para);
    } else {
      // 极少见：正文被拆成多段，追加到正文
      content += '\n\n' + cleanText(para);
    }
  }

  if (!sourceLine && content) {
    // 没有正文、第一段就是来源行的情况
    const first = paras[0] || '';
    if (first.includes(' · ')) {
      content = '';
      sourceLine = parseSourceLine(first);
    }
  }

  const sourceType = sourceLine && sourceLine.type ? sourceLine.type : '';
  return {
    id: anchorId || null,
    title: head.title,
    url: head.url,
    score: head.score,
    content,
    source: sourceLine ? sourceLine.text : '',
    sourceType: sourceType || 'other',
    sourceTypeLabel: sourceType ? SOURCE_TYPE_LABELS.get(sourceType) || sourceType : '其他',
    discussion: sourceLine ? sourceLine.discussion : null,
    blocks,
    references,
    tags,
  };
}

function parseDigest(markdown, fileDate) {
  const md = String(markdown).replace(/\r\n/g, '\n');

  let title = 'Horizon 每日速递';
  let date = fileDate || '';
  const firstLine = md.split('\n', 1)[0] || '';
  const hm = /^#\s+(.*?)\s+-\s+(\d{4}-\d{2}-\d{2})\s*$/.exec(firstLine);
  if (hm) {
    title = cleanText(hm[1]);
    date = hm[2];
  }

  let overview = '';
  const om = /^>\s*(.+)$/m.exec(md);
  if (om) overview = cleanText(om[1]);

  const empty = !/^##\s+/m.test(md);
  let emptyMessage = '';
  if (empty) {
    const tailStart = om ? om.index + om[0].length : 0;
    emptyMessage = cleanText(md.slice(tailStart).replace(/^\s*---\s*$/gm, ''));
  }

  const groups = [];
  if (!empty) {
    const firstGroup = md.search(/^##\s+/m);
    const body = md.slice(firstGroup);
    const parts = body.split(/^##\s+(.+)$/m);
    for (let i = 1; i < parts.length; i += 2) {
      const name = cleanText(parts[i] || '');
      const groupBody = parts[i + 1] || '';
      const items = [];
      const segs = groupBody.split(/^<a id="([^"]+)"><\/a>[ \t]*$/m);
      for (let j = 1; j < segs.length; j += 2) {
        const item = parseItem(segs[j + 1] || '', segs[j]);
        if (item) items.push(item);
      }
      groups.push({ id: PROFILE_IDS.get(name) || name, name, items });
    }
  }

  return {
    date,
    title,
    overview,
    empty,
    emptyMessage,
    groups,
  };
}

function readSummaries(sourceDir) {
  const sumDir = path.join(sourceDir, 'data', 'summaries');
  if (!fs.existsSync(sumDir)) return [];
  const files = fs
    .readdirSync(sumDir)
    .filter((f) => FILE_RE.test(f))
    .sort((a, b) => b.localeCompare(a))
    .slice(0, MAX_DIGESTS);
  return files.map((f) => {
    const date = FILE_RE.exec(f)[1];
    const text = fs.readFileSync(path.join(sumDir, f), 'utf8');
    return parseDigest(text, date);
  });
}

function main() {
  let sourceDir = argValue('--source');
  let tmpDir = null;

  if (!sourceDir) {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'horizon-data-'));
    console.log(`Cloning ${HORIZON_REPO} (${HORIZON_BRANCH}) ...`);
    execFileSync(
      'git',
      ['clone', '--depth', '1', '--single-branch', '--branch', HORIZON_BRANCH, HORIZON_REPO, tmpDir],
      { stdio: 'inherit' }
    );
    sourceDir = tmpDir;
  }

  let digests = [];
  try {
    digests = readSummaries(sourceDir);
  } finally {
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* ignore cleanup errors */
      }
    }
  }

  let prev = null;
  try {
    prev = JSON.parse(fs.readFileSync(OUT_FILE, 'utf8'));
  } catch {
    prev = null;
  }

  const same = prev && JSON.stringify(prev.digests) === JSON.stringify(digests);
  if (same) {
    console.log(`No digest changes (${digests.length} digests already up to date).`);
    return;
  }

  const next = {
    updated_at: new Date().toISOString(),
    source: 'abto-467/horizon',
    digests,
  };

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(next, null, 2) + '\n', 'utf8');

  const itemCount = digests.reduce(
    (sum, d) => sum + d.groups.reduce((g, grp) => g + grp.items.length, 0),
    0
  );
  console.log(
    `Wrote ${path.relative(ROOT, OUT_FILE)}: ${digests.length} digest(s), ${itemCount} item(s), latest=${digests[0] ? digests[0].date : 'none'}.`
  );
}

main();
