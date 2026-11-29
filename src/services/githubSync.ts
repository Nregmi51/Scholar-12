import mammoth from 'mammoth';
import { StudyDocument } from '../types/study';
import { detectSubject } from '../utils/subjects';

export interface ParsedGitHubRepo {
  owner: string;
  repo: string;
  subPath: string;
}

const ALLOWED_EXTS = ['.md', '.markdown', '.txt', '.html', '.htm', '.docx'];

export function parseGitHubUrl(input: string): ParsedGitHubRepo | null {
  const cleaned = input.trim().replace(/\/+$/, '');
  if (!cleaned) return null;

  const shortMatch = cleaned.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/(.*))?$/);
  if (shortMatch && !cleaned.includes('github.com')) {
    return {
      owner: shortMatch[1],
      repo: shortMatch[2],
      subPath: shortMatch[3] || '',
    };
  }

  try {
    const url = new URL(cleaned.startsWith('http') ? cleaned : `https://${cleaned}`);
    if (!url.hostname.includes('github.com')) return null;
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length < 2) return null;

    const owner = parts[0];
    const repo = parts[1].replace(/\.git$/, '');
    let subPath = '';
    if (parts.length > 4 && (parts[2] === 'tree' || parts[2] === 'blob')) {
      subPath = parts.slice(4).join('/');
    } else if (parts.length > 2) {
      subPath = parts.slice(2).join('/');
    }
    return { owner, repo, subPath };
  } catch {
    return null;
  }
}

function estimateReadTime(text: string): number {
  const plain = text.replace(/<[^>]+>/g, ' ').trim();
  const words = plain ? plain.split(/\s+/).length : 0;
  return Math.max(1, Math.round(words / 180));
}

function formatDocTitle(fileName: string): string {
  return fileName
    .replace(/\.[^.]+$/, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeQuotedPrintableUtf8(str: string): string {
  const cleaned = str.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(cleaned.slice(i + 1, i + 3))) {
      bytes.push(parseInt(cleaned.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const code = cleaned.charCodeAt(i);
      if (code < 128) {
        bytes.push(code);
      } else {
        encoder.encode(cleaned[i]).forEach((b) => bytes.push(b));
      }
    }
  }
  return new TextDecoder('utf-8').decode(new Uint8Array(bytes));
}

function extractBodyFromHtmlOrMht(raw: string): string {
  let content = raw;

  // Handle MHT / MIME wrapper (used by html-docx-js / Word afchunk.mht)
  if (/Content-Type:\s*text\/html/i.test(raw)) {
    const htmlPartMatch = raw.match(
      /Content-Type:\s*text\/html[\s\S]*?(?:\r?\n\r?\n)([\s\S]*?)(?:\r?\n--[A-Za-z0-9=_.-]+|$)/i
    );
    const headerBlock = raw.slice(0, raw.search(/\r?\n\r?\n/) + 4);
    const partSlice = htmlPartMatch ? htmlPartMatch[0] : raw;
    const bodyStart = partSlice.search(/\r?\n\r?\n/);
    const partHeaders = bodyStart >= 0 ? partSlice.slice(0, bodyStart) : headerBlock;
    const partPayload = bodyStart >= 0 ? partSlice.slice(bodyStart).trim() : raw;

    if (/Content-Transfer-Encoding:\s*base64/i.test(partHeaders)) {
      try {
        const b64 = partPayload.replace(/\s+/g, '');
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        content = new TextDecoder('utf-8').decode(bytes);
      } catch {
        content = partPayload;
      }
    } else if (/Content-Transfer-Encoding:\s*quoted-printable/i.test(partHeaders)) {
      content = decodeQuotedPrintableUtf8(partPayload);
    } else {
      content = partPayload;
    }
  }

  const bodyMatch = content.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  return (bodyMatch ? bodyMatch[1] : content).trim();
}

async function inflateRawBytes(compressed: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream('deflate-raw' as CompressionFormat);
  const writer = ds.writable.getWriter();
  await writer.write(new Uint8Array(compressed));
  await writer.close();
  const ab = await new Response(ds.readable).arrayBuffer();
  return new Uint8Array(ab);
}

async function extractZipTextEntries(
  buffer: ArrayBuffer
): Promise<Record<string, string>> {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  const decoder = new TextDecoder('utf-8');
  const entries: Record<string, string> = {};

  // Locate End of Central Directory (PK\x05\x06)
  let eocdOffset = -1;
  const minOffset = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return entries;

  const cdCount = view.getUint16(eocdOffset + 10, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);

  for (let idx = 0; idx < cdCount; idx++) {
    if (cdOffset + 46 > bytes.length) break;
    if (view.getUint32(cdOffset, true) !== 0x02014b50) break;

    const method = view.getUint16(cdOffset + 10, true);
    const compSize = view.getUint32(cdOffset + 20, true);
    const nameLen = view.getUint16(cdOffset + 28, true);
    const extraLen = view.getUint16(cdOffset + 30, true);
    const commentLen = view.getUint16(cdOffset + 32, true);
    const localHeaderOffset = view.getUint32(cdOffset + 42, true);

    const name = decoder.decode(bytes.subarray(cdOffset + 46, cdOffset + 46 + nameLen));
    cdOffset += 46 + nameLen + extraLen + commentLen;

    if (!/\.(html?|mht|xml|txt)$/i.test(name)) continue;
    if (localHeaderOffset + 30 > bytes.length) continue;

    const lhNameLen = view.getUint16(localHeaderOffset + 26, true);
    const lhExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const slice = bytes.subarray(dataStart, dataStart + compSize);

    try {
      if (method === 0) {
        entries[name] = decoder.decode(slice);
      } else if (method === 8) {
        const out = await inflateRawBytes(slice);
        entries[name] = decoder.decode(out);
      }
    } catch {
      // Ignore unreadable entry
    }
  }
  return entries;
}

async function extractDocxFallbackHtml(
  arrayBuffer: ArrayBuffer,
  mammothMessages: Array<{ message: string }>
): Promise<string> {
  const bytes = new Uint8Array(arrayBuffer);

  // 1. If the file isn't a ZIP (e.g. HTML saved directly with .docx extension)
  if (bytes.length >= 2 && !(bytes[0] === 0x50 && bytes[1] === 0x4b)) {
    const rawText = new TextDecoder('utf-8').decode(bytes);
    if (/<[a-z][\s\S]*>/i.test(rawText)) {
      return extractBodyFromHtmlOrMht(rawText);
    }
    return rawText
      .split(/\r?\n\r?\n/)
      .map((p) => `<p>${p}</p>`)
      .join('');
  }

  // 2. Inspect ZIP entries for altChunk HTML/MHT or document.xml text
  try {
    const entries = await extractZipTextEntries(arrayBuffer);
    const htmlKey = Object.keys(entries).find((k) =>
      /(afchunk|altchunk|\.(html?|mht)$)/i.test(k)
    );
    if (htmlKey && entries[htmlKey]) {
      const extracted = extractBodyFromHtmlOrMht(entries[htmlKey]);
      if (extracted.trim()) return extracted;
    }

    const docXml = entries['word/document.xml'];
    if (docXml) {
      const parser = new DOMParser();
      const xml = parser.parseFromString(docXml, 'application/xml');
      const paras = Array.from(xml.getElementsByTagName('w:p'))
        .map((p) =>
          Array.from(p.getElementsByTagName('w:t'))
            .map((t) => t.textContent || '')
            .join('')
            .trim()
        )
        .filter(Boolean);
      if (paras.length > 0) {
        return paras.map((p) => `<p>${p}</p>`).join('');
      }
    }
  } catch {
    // Fall through to diagnostic below
  }

  const warn = mammothMessages.map((m) => m.message).join('; ');
  return `<p>Could not extract text from .docx (${arrayBuffer.byteLength} bytes). ${warn}</p>`;
}

interface GitHubContentItem {
  name: string;
  path: string;
  type: 'file' | 'dir';
  download_url: string | null;
}

export async function fetchRepoDocuments(
  owner: string,
  repo: string,
  subPath = '',
  token?: string
): Promise<StudyDocument[]> {
  const apiUrl = `https://api.github.com/repos/${owner}/${repo}/contents/${subPath}`;
  const headers: HeadersInit = {
    Accept: 'application/vnd.github.v3+json',
  };
  if (token?.trim()) {
    headers['Authorization'] = `Bearer ${token.trim()}`;
  }

  const res = await fetch(apiUrl, { headers });
  if (!res.ok) {
    throw new Error(`GitHub API error (${res.status}): Could not fetch ${owner}/${repo}`);
  }

  const items: GitHubContentItem[] = await res.json();
  const docs: StudyDocument[] = [];

  for (const item of items) {
    if (item.type === 'dir') {
      const nested = await fetchRepoDocuments(owner, repo, item.path, token);
      docs.push(...nested);
      continue;
    }

    if (item.type !== 'file' || !item.download_url) continue;
    const extMatch = item.name.toLowerCase().match(/\.[^.]+$/);
    const ext = extMatch ? extMatch[0] : '';
    if (!ALLOWED_EXTS.includes(ext)) continue;

    const rawHeaders: HeadersInit = {};
    if (token?.trim()) {
      rawHeaders['Authorization'] = `Bearer ${token.trim()}`;
    }

    const rawRes = await fetch(item.download_url, { headers: rawHeaders });
    if (!rawRes.ok) continue;

    let docContent = '';
    let format: StudyDocument['format'] = 'text';

    if (ext === '.docx') {
      const arrayBuffer = await rawRes.arrayBuffer();
      const result = await mammoth.convertToHtml({ arrayBuffer });
      const htmlVal = (result.value || '').trim();
      const plainCheck = htmlVal.replace(/<[^>]+>/g, '').trim();

      docContent = plainCheck
        ? htmlVal
        : await extractDocxFallbackHtml(arrayBuffer, result.messages || []);
      format = 'docx';
    } else {
      docContent = await rawRes.text();
      if (ext === '.html' || ext === '.htm') format = 'html';
      else if (ext === '.md' || ext === '.markdown') format = 'markdown';
      else format = 'text';
    }

    const folderName = item.path.includes('/') ? item.path.split('/').slice(-2, -1)[0] : repo;
    const subject = detectSubject(folderName, item.name);

    docs.push({
      id: `gh-${owner}-${repo}-${item.path}`.replace(/[^a-zA-Z0-9_-]/g, '_'),
      title: formatDocTitle(item.name),
      subject,
      format,
      content: docContent,
      source: 'github',
      repoPath: `${owner}/${repo}/${item.path}`,
      updatedAt: new Date().toISOString(),
      readTimeMinutes: estimateReadTime(docContent),
      progress: 0,
      isBookmarked: false,
    });
  }

  return docs;
}
